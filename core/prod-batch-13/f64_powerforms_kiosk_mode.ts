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

export const F64_FEATURE_CODE = 'R33-F64';
export const F64_EVENT_TYPE = 'com.signet.r33.public_powerforms_tablet_kiosk_mode.v1';

export const f64CreateSchema = z.object({
  templateId: z.string().min(2).max(128),
  mode: z.enum(['PUBLIC_POWERFORM', 'TABLET_KIOSK']),
  kioskDeviceId: z.string().min(2).max(128).optional(),
  autoWipeSessionOnComplete: z.boolean().default(true),
  sessionIdleTtlSeconds: z.number().int().min(15).max(3600).default(120),
  maxSubmissionsPerDay: z.number().int().min(1).max(10000).default(500),
});

export const f64UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['ACTIVE_KIOSK', 'PAUSED', 'QUOTA_REACHED', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F64CreateInput = z.infer<typeof f64CreateSchema>;
export type F64UpdateInput = z.infer<typeof f64UpdateSchema>;

export type F64PayloadState = {
  templateId: string;
  mode: F64CreateInput['mode'];
  kioskDeviceId?: string;
  autoWipeSessionOnComplete: boolean;
  sessionIdleTtlSeconds: number;
  maxSubmissionsPerDay: number;
  kioskTokenDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F64ServiceResult<TData> =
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

export const validatePowerformKioskPolicy = (input: {
  mode: F64CreateInput['mode'];
  autoWipeSessionOnComplete: boolean;
  sessionIdleTtlSeconds: number;
}): { ok: true } | { ok: false; code: 'KIOSK_AUTO_WIPE_REQUIRED' | 'KIOSK_TTL_EXCEEDS_LIMIT'; message: string } => {
  if (input.mode === 'TABLET_KIOSK' && !input.autoWipeSessionOnComplete) {
    return {
      ok: false,
      code: 'KIOSK_AUTO_WIPE_REQUIRED',
      message: 'Unattended TABLET_KIOSK mode requires autoWipeSessionOnComplete=true to prevent PII leakage',
    };
  }

  if (input.mode === 'TABLET_KIOSK' && input.sessionIdleTtlSeconds > 300) {
    return {
      ok: false,
      code: 'KIOSK_TTL_EXCEEDS_LIMIT',
      message: 'TABLET_KIOSK idle session TTL must be <= 300 seconds',
    };
  }

  return { ok: true };
};

export const createF64PowerformKioskService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createKiosk = async (
    principal: ProdPrincipal,
    rawInput: F64CreateInput,
    idempotencyKey: string,
  ): Promise<
    F64ServiceResult<{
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
        message: 'PowerForms & Tablet Kiosk service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for PowerForms & Tablet Kiosk',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const policy = validatePowerformKioskPolicy({
      mode: rawInput.mode,
      autoWipeSessionOnComplete: rawInput.autoWipeSessionOnComplete,
      sessionIdleTtlSeconds: rawInput.sessionIdleTtlSeconds,
    });
    if (!policy.ok) {
      return {
        ok: false,
        status: 400,
        code: policy.code,
        message: policy.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const requestHash = computePayloadHash(rawInput);
    const kioskTokenDigestHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.templateId}:${rawInput.mode}:${rawInput.kioskDeviceId ?? 'public'}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'ACTIVE_KIOSK',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F64_EVENT_TYPE,
      source: '/api/v2/documenso/powerforms-kiosk-mode',
      subject: rawInput.templateId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        templateId: rawInput.templateId,
        mode: rawInput.mode,
        autoWipeSessionOnComplete: rawInput.autoWipeSessionOnComplete,
        kioskTokenDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F64PayloadState = {
      templateId: rawInput.templateId,
      mode: rawInput.mode,
      kioskDeviceId: rawInput.kioskDeviceId,
      autoWipeSessionOnComplete: rawInput.autoWipeSessionOnComplete,
      sessionIdleTtlSeconds: rawInput.sessionIdleTtlSeconds,
      maxSubmissionsPerDay: rawInput.maxSubmissionsPerDay,
      kioskTokenDigestHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'ACTIVE_KIOSK',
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
          message: 'Idempotency-Key was already used with a different PowerForm kiosk payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F64PayloadState>;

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

  const getKiosk = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F64ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'PowerForm kiosk configuration not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F64PayloadState>;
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

  const listKiosks = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F64ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateKiosk = async (
    principal: ProdPrincipal,
    id: string,
    input: F64UpdateInput,
  ): Promise<
    F64ServiceResult<{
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
        message: 'PowerForm kiosk configuration not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F64PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F64_EVENT_TYPE,
      source: '/api/v2/documenso/powerforms-kiosk-mode',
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

    const nextPayload: F64PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the PowerForm kiosk and retry'
            : 'PowerForm kiosk configuration not found',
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

  const deleteKiosk = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F64ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'PowerForm kiosk configuration not found or already deleted',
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

  const formatSseForKiosk = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F64ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getKiosk(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F64PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F64_EVENT_TYPE,
        source: '/api/v2/documenso/powerforms-kiosk-mode',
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
    createKiosk,
    getKiosk,
    listKiosks,
    updateKiosk,
    deleteKiosk,
    formatSseForKiosk,
  };
};
