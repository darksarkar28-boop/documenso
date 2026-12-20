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

export const F74_FEATURE_CODE = 'R33-F74';
export const F74_EVENT_TYPE = 'com.signet.r33.wcag_2_2_aa_accessible_signing_flow.v1';

export const f74CreateSchema = z.object({
  envelopeId: z.string().min(2).max(128),
  normalTextContrastRatio: z.number().min(1).max(21),
  largeTextContrastRatio: z.number().min(1).max(21),
  keyboardNavigable: z.boolean(),
  screenReaderLabelsComplete: z.boolean(),
  focusIndicatorVisible: z.boolean().default(true),
});

export const f74UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['WCAG_AA_VERIFIED', 'REMEDIATION_NEEDED', 'SIGNED_ACCESSIBLE', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F74CreateInput = z.infer<typeof f74CreateSchema>;
export type F74UpdateInput = z.infer<typeof f74UpdateSchema>;

export type F74PayloadState = {
  envelopeId: string;
  normalTextContrastRatio: number;
  largeTextContrastRatio: number;
  keyboardNavigable: true;
  screenReaderLabelsComplete: true;
  focusIndicatorVisible: boolean;
  wcagConformanceDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F74ServiceResult<TData> =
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

export const validateWcag22AaCompliance = (input: {
  normalTextContrastRatio: number;
  largeTextContrastRatio: number;
  keyboardNavigable: boolean;
  screenReaderLabelsComplete: boolean;
}): { ok: true } | { ok: false; code: 'WCAG_22_AA_NON_COMPLIANT'; message: string } => {
  if (input.normalTextContrastRatio < 4.5 || input.largeTextContrastRatio < 3.0) {
    return {
      ok: false,
      code: 'WCAG_22_AA_NON_COMPLIANT',
      message: 'WCAG 2.2 AA requires contrast ratio >= 4.5:1 for normal text and >= 3.0:1 for large text',
    };
  }

  if (!input.keyboardNavigable || !input.screenReaderLabelsComplete) {
    return {
      ok: false,
      code: 'WCAG_22_AA_NON_COMPLIANT',
      message: 'WCAG 2.2 AA signing flow requires keyboardNavigable=true and screenReaderLabelsComplete=true',
    };
  }

  return { ok: true };
};

export const createF74WcagSigningService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createWcagFlow = async (
    principal: ProdPrincipal,
    rawInput: F74CreateInput,
    idempotencyKey: string,
  ): Promise<
    F74ServiceResult<{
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
        message: 'WCAG 2.2 AA signing flow service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for WCAG 2.2 AA signing flow',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const compliance = validateWcag22AaCompliance(rawInput);
    if (!compliance.ok) {
      return {
        ok: false,
        status: 400,
        code: compliance.code,
        message: compliance.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const requestHash = computePayloadHash(rawInput);
    const wcagConformanceDigestHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.envelopeId}:${rawInput.normalTextContrastRatio}:${rawInput.largeTextContrastRatio}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'WCAG_AA_VERIFIED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F74_EVENT_TYPE,
      source: '/api/v2/documenso/wcag-accessible-signing',
      subject: rawInput.envelopeId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        envelopeId: rawInput.envelopeId,
        normalTextContrastRatio: rawInput.normalTextContrastRatio,
        wcagConformanceDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F74PayloadState = {
      envelopeId: rawInput.envelopeId,
      normalTextContrastRatio: rawInput.normalTextContrastRatio,
      largeTextContrastRatio: rawInput.largeTextContrastRatio,
      keyboardNavigable: true,
      screenReaderLabelsComplete: true,
      focusIndicatorVisible: rawInput.focusIndicatorVisible,
      wcagConformanceDigestHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'WCAG_AA_VERIFIED',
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
          message: 'Idempotency-Key was already used with a different WCAG signing flow payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F74PayloadState>;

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

  const getWcagFlow = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F74ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'WCAG signing flow record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F74PayloadState>;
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

  const listWcagFlows = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F74ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateWcagFlow = async (
    principal: ProdPrincipal,
    id: string,
    input: F74UpdateInput,
  ): Promise<
    F74ServiceResult<{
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
        message: 'WCAG signing flow record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F74PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F74_EVENT_TYPE,
      source: '/api/v2/documenso/wcag-accessible-signing',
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

    const nextPayload: F74PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the WCAG flow and retry'
            : 'WCAG signing flow record not found',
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

  const deleteWcagFlow = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F74ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'WCAG signing flow record not found or already deleted',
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

  const formatSseForWcagFlow = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F74ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getWcagFlow(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F74PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F74_EVENT_TYPE,
        source: '/api/v2/documenso/wcag-accessible-signing',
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
    createWcagFlow,
    getWcagFlow,
    listWcagFlows,
    updateWcagFlow,
    deleteWcagFlow,
    formatSseForWcagFlow,
  };
};
