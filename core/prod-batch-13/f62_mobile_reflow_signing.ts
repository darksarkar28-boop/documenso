import { performance } from 'node:perf_hooks';
import { z } from 'zod';

import type { FeatureStateRepository, FeatureStateRow } from '../prod-batch-1/prisma_repositories';
import {
  type AuditTransition,
  appendAuditTransition,
  type CloudEventEnvelope,
  computePayloadHash,
  createCloudEvent,
  createTenantResilienceController,
  formatCloudEventSse,
  hmacSha256Hex,
  measureServerLatencyMs,
  verifyAuditChain,
} from '../prod-batch-1/shared_primitives';
import type { ProdPrincipal } from '../prod-foundation/prod_auth_guard';

export const F62_FEATURE_CODE = 'R33-F62';
export const F62_EVENT_TYPE = 'com.signet.r33.mobile_first_reflow_signing_ux.v1';

export const f62CreateSchema = z.object({
  envelopeId: z.string().min(2).max(128),
  viewportWidthPx: z.number().int().min(320).max(1440),
  touchTargetSizePx: z.number().int().min(16).max(96),
  sourcePdfSha256Hex: z.string().regex(/^[a-f0-9]{64}$/),
  reflowBlockCount: z.number().int().positive().max(500),
  highContrastEnabled: z.boolean().default(false),
});

export const f62UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['REFLOW_READY', 'SIGNED_MOBILE', 'FALLBACK_PDF', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F62CreateInput = z.infer<typeof f62CreateSchema>;
export type F62UpdateInput = z.infer<typeof f62UpdateSchema>;
export type F62Breakpoint = 'MOBILE_SM' | 'TABLET_MD' | 'DESKTOP_LG';

export type F62ProfileValidationResult =
  | {
      ok: true;
      breakpoint: F62Breakpoint;
    }
  | {
      ok: false;
      code: 'TOUCH_TARGET_BELOW_WCAG_MIN';
      message: string;
    };

export type F62PayloadState = {
  envelopeId: string;
  viewportWidthPx: number;
  touchTargetSizePx: number;
  sourcePdfSha256Hex: string;
  reflowBlockCount: number;
  highContrastEnabled: boolean;
  breakpoint: F62Breakpoint;
  reflowParityDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F62ServiceResult<TData> =
  | {
      ok: true;
      status: 200 | 201;
      data: TData;
      latencyMs: number;
    }
  | {
      ok: false;
      status: 400 | 404 | 409 | 429 | 503;
      code: string;
      message: string;
      latencyMs: number;
    };

export const validateMobileReflowProfile = (input: {
  viewportWidthPx: number;
  touchTargetSizePx: number;
}): F62ProfileValidationResult => {
  if (input.touchTargetSizePx < 44) {
    return {
      ok: false,
      code: 'TOUCH_TARGET_BELOW_WCAG_MIN',
      message: 'touchTargetSizePx must be at least 44px to satisfy WCAG minimum touch target requirements',
    };
  }

  const breakpoint: F62Breakpoint =
    input.viewportWidthPx < 640 ? 'MOBILE_SM' : input.viewportWidthPx < 1024 ? 'TABLET_MD' : 'DESKTOP_LG';

  return {
    ok: true,
    breakpoint,
  };
};

export const createF62MobileReflowService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createReflowSession = async (
    principal: ProdPrincipal,
    rawInput: F62CreateInput,
    idempotencyKey: string,
  ): Promise<
    F62ServiceResult<{
      record: FeatureStateRow;
      replayed: boolean;
      event: CloudEventEnvelope<Record<string, unknown>>;
    }>
  > => {
    const startMark = performance.now();

    if (resilience.isTenantDegraded(principal.tenantId)) {
      return {
        ok: false,
        status: 503,
        code: 'TENANT_CIRCUIT_OPEN',
        message: 'Mobile-first reflow signing UX is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for mobile-first reflow signing UX',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const profileCheck = validateMobileReflowProfile(rawInput);
    if (!profileCheck.ok) {
      return {
        ok: false,
        status: 400,
        code: profileCheck.code,
        message: profileCheck.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const initialStatus = 'REFLOW_READY';
    const requestHash = computePayloadHash({
      envelopeId: rawInput.envelopeId,
      viewportWidthPx: rawInput.viewportWidthPx,
      touchTargetSizePx: rawInput.touchTargetSizePx,
      sourcePdfSha256Hex: rawInput.sourcePdfSha256Hex,
      reflowBlockCount: rawInput.reflowBlockCount,
      highContrastEnabled: rawInput.highContrastEnabled,
      breakpoint: profileCheck.breakpoint,
    });

    const parityInput = [
      principal.tenantId,
      rawInput.envelopeId,
      rawInput.sourcePdfSha256Hex,
      profileCheck.breakpoint,
      rawInput.reflowBlockCount,
      rawInput.highContrastEnabled,
    ].join(':');
    const reflowParityDigestHex = hmacSha256Hex(parityInput, deps.getSigningSecret());

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: initialStatus,
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F62_EVENT_TYPE,
      source: '/api/v2/documenso/mobile-reflow-signing',
      subject: rawInput.envelopeId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        envelopeId: rawInput.envelopeId,
        viewportWidthPx: rawInput.viewportWidthPx,
        touchTargetSizePx: rawInput.touchTargetSizePx,
        breakpoint: profileCheck.breakpoint,
        reflowBlockCount: rawInput.reflowBlockCount,
        highContrastEnabled: rawInput.highContrastEnabled,
        reflowParityDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F62PayloadState = {
      envelopeId: rawInput.envelopeId,
      viewportWidthPx: rawInput.viewportWidthPx,
      touchTargetSizePx: rawInput.touchTargetSizePx,
      sourcePdfSha256Hex: rawInput.sourcePdfSha256Hex,
      reflowBlockCount: rawInput.reflowBlockCount,
      highContrastEnabled: rawInput.highContrastEnabled,
      breakpoint: profileCheck.breakpoint,
      reflowParityDigestHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: initialStatus,
        payloadJson: payloadState as unknown as Record<string, unknown>,
        auditChecksum: latestAuditChecksum,
        unitsConsumed: 1,
      });

      resilience.recordTenantSuccess(principal.tenantId);

      if (persisted.outcome === 'CONFLICT') {
        return {
          ok: false,
          status: 409,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'Idempotency-Key was already used with a different mobile reflow session payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F62PayloadState>;

      return {
        ok: true,
        status: persisted.outcome === 'CREATED' ? 201 : 200,
        data: {
          record: persisted.record,
          replayed: persisted.outcome === 'REPLAYED',
          event: persistedPayload.latestEvent ?? event,
        },
        latencyMs: measureServerLatencyMs(startMark),
      };
    } catch (error) {
      resilience.recordTenantFailure(principal.tenantId);
      throw error;
    }
  };

  const getReflowSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F62ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Mobile reflow signing session not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F62PayloadState>;
    const verification = verifyAuditChain(payload.auditChain ?? []);

    return {
      ok: true,
      status: 200,
      data: {
        record,
        auditValid: verification.valid,
      },
      latencyMs: measureServerLatencyMs(startMark),
    };
  };

  const listReflowSessions = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F62ServiceResult<{ items: FeatureStateRow[] }>> => {
    const startMark = performance.now();
    const items = await deps.repository.listByTenant(principal.tenantId, limit);

    return {
      ok: true,
      status: 200,
      data: {
        items,
      },
      latencyMs: measureServerLatencyMs(startMark),
    };
  };

  const updateReflowSession = async (
    principal: ProdPrincipal,
    id: string,
    input: F62UpdateInput,
  ): Promise<
    F62ServiceResult<{
      record: FeatureStateRow;
      event: CloudEventEnvelope<Record<string, unknown>>;
    }>
  > => {
    const startMark = performance.now();
    const existing = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!existing) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Mobile reflow signing session not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F62PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F62_EVENT_TYPE,
      source: '/api/v2/documenso/mobile-reflow-signing',
      subject: existing.id,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        fromStatus: existing.status,
        toStatus: input.status,
        version: input.expectedVersion + 1,
        auditChecksum: nextAuditChecksum,
      },
    });

    const nextPayload: F62PayloadState = {
      ...prevPayload,
      note: input.note ?? prevPayload.note,
      auditChain: nextChain,
      latestEvent: event,
    };

    const updated = await deps.repository.updateWithOptimisticLock({
      tenantId: principal.tenantId,
      id,
      expectedVersion: input.expectedVersion,
      status: input.status,
      payloadJson: nextPayload as unknown as Record<string, unknown>,
      auditChecksum: nextAuditChecksum,
    });

    if (!updated.ok) {
      return {
        ok: false,
        status: updated.reason === 'NOT_FOUND' ? 404 : 409,
        code: updated.reason,
        message:
          updated.reason === 'VERSION_CONFLICT'
            ? 'Optimistic lock version mismatch; refresh the mobile reflow session and retry'
            : 'Mobile reflow signing session not found',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    return {
      ok: true,
      status: 200,
      data: {
        record: updated.record,
        event,
      },
      latencyMs: measureServerLatencyMs(startMark),
    };
  };

  const deleteReflowSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F62ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
    const startMark = performance.now();
    const res = await deps.repository.softDeletePreservingLedger({
      tenantId: principal.tenantId,
      id,
    });

    if (!res.deleted) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Mobile reflow signing session not found or already deleted',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    return {
      ok: true,
      status: 200,
      data: {
        deleted: true,
        ledgerPreserved: true,
      },
      latencyMs: measureServerLatencyMs(startMark),
    };
  };

  const formatSseForReflowSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F62ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getReflowSession(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F62PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F62_EVENT_TYPE,
        source: '/api/v2/documenso/mobile-reflow-signing',
        subject: found.data.record.id,
        data: {
          status: found.data.record.status,
          version: found.data.record.version,
          auditChecksum: found.data.record.audit_checksum,
        },
      });

    return {
      ok: true,
      status: 200,
      data: {
        sseFrame: formatCloudEventSse(event),
      },
      latencyMs: measureServerLatencyMs(startMark),
    };
  };

  return {
    createReflowSession,
    getReflowSession,
    listReflowSessions,
    updateReflowSession,
    deleteReflowSession,
    formatSseForReflowSession,
  };
};
