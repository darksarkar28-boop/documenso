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

export const F69_FEATURE_CODE = 'R33-F69';
export const F69_EVENT_TYPE = 'com.signet.r33.r07_signing_funnel_friction_bi.v1';

export const f69CreateSchema = z.object({
  cohortLabel: z.string().min(2).max(128),
  sentCount: z.number().int().positive(),
  openedCount: z.number().int().nonnegative(),
  fieldInteractedCount: z.number().int().nonnegative(),
  completedCount: z.number().int().nonnegative(),
  medianTimeToSignSeconds: z.number().nonnegative(),
});

export const f69UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['SNAPSHOT_COMPUTED', 'FRICTION_ALERT', 'REVIEWED', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F69CreateInput = z.infer<typeof f69CreateSchema>;
export type F69UpdateInput = z.infer<typeof f69UpdateSchema>;

export type F69FunnelMetrics = {
  completionRatePct: number;
  highestFrictionStage: 'SENT_TO_OPENED' | 'OPENED_TO_INTERACTED' | 'INTERACTED_TO_COMPLETED';
  maxDropOffCount: number;
  initialStatus: 'SNAPSHOT_COMPUTED' | 'FRICTION_ALERT';
};

export type F69PayloadState = {
  cohortLabel: string;
  sentCount: number;
  openedCount: number;
  fieldInteractedCount: number;
  completedCount: number;
  medianTimeToSignSeconds: number;
  metrics: F69FunnelMetrics;
  biDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F69ServiceResult<TData> =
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

export const computeSigningFunnelFriction = (input: {
  sentCount: number;
  openedCount: number;
  fieldInteractedCount: number;
  completedCount: number;
}): { ok: true; metrics: F69FunnelMetrics } | { ok: false; code: 'FUNNEL_MONOTONICITY_VIOLATION'; message: string } => {
  if (
    input.openedCount > input.sentCount ||
    input.fieldInteractedCount > input.openedCount ||
    input.completedCount > input.fieldInteractedCount
  ) {
    return {
      ok: false,
      code: 'FUNNEL_MONOTONICITY_VIOLATION',
      message:
        'Signing funnel counts must be monotonically non-increasing: sent >= opened >= fieldInteracted >= completed',
    };
  }

  const dropSentToOpened = input.sentCount - input.openedCount;
  const dropOpenedToInteracted = input.openedCount - input.fieldInteractedCount;
  const dropInteractedToCompleted = input.fieldInteractedCount - input.completedCount;

  let highestFrictionStage: F69FunnelMetrics['highestFrictionStage'] = 'SENT_TO_OPENED';
  let maxDropOffCount = dropSentToOpened;

  if (dropOpenedToInteracted > maxDropOffCount) {
    highestFrictionStage = 'OPENED_TO_INTERACTED';
    maxDropOffCount = dropOpenedToInteracted;
  }

  if (dropInteractedToCompleted > maxDropOffCount) {
    highestFrictionStage = 'INTERACTED_TO_COMPLETED';
    maxDropOffCount = dropInteractedToCompleted;
  }

  const completionRatePct = Number(((input.completedCount / input.sentCount) * 100).toFixed(2));
  const initialStatus = completionRatePct < 50 ? 'FRICTION_ALERT' : 'SNAPSHOT_COMPUTED';

  return {
    ok: true,
    metrics: {
      completionRatePct,
      highestFrictionStage,
      maxDropOffCount,
      initialStatus,
    },
  };
};

export const createF69FunnelBiService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createFunnelSnapshot = async (
    principal: ProdPrincipal,
    rawInput: F69CreateInput,
    idempotencyKey: string,
  ): Promise<
    F69ServiceResult<{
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
        message: 'Signing funnel BI service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for signing funnel BI',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const computed = computeSigningFunnelFriction(rawInput);
    if (!computed.ok) {
      return {
        ok: false,
        status: 400,
        code: computed.code,
        message: computed.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const requestHash = computePayloadHash(rawInput);
    const biDigestHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.cohortLabel}:${computed.metrics.completionRatePct}:${computed.metrics.highestFrictionStage}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: computed.metrics.initialStatus,
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F69_EVENT_TYPE,
      source: '/api/v2/documenso/signing-funnel-friction-bi',
      subject: rawInput.cohortLabel,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        cohortLabel: rawInput.cohortLabel,
        completionRatePct: computed.metrics.completionRatePct,
        highestFrictionStage: computed.metrics.highestFrictionStage,
        biDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F69PayloadState = {
      cohortLabel: rawInput.cohortLabel,
      sentCount: rawInput.sentCount,
      openedCount: rawInput.openedCount,
      fieldInteractedCount: rawInput.fieldInteractedCount,
      completedCount: rawInput.completedCount,
      medianTimeToSignSeconds: rawInput.medianTimeToSignSeconds,
      metrics: computed.metrics,
      biDigestHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: computed.metrics.initialStatus,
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
          message: 'Idempotency-Key was already used with a different signing funnel BI payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F69PayloadState>;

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

  const getFunnelSnapshot = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F69ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Signing funnel BI snapshot not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F69PayloadState>;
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

  const listFunnelSnapshots = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F69ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateFunnelSnapshot = async (
    principal: ProdPrincipal,
    id: string,
    input: F69UpdateInput,
  ): Promise<
    F69ServiceResult<{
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
        message: 'Signing funnel BI snapshot not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F69PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F69_EVENT_TYPE,
      source: '/api/v2/documenso/signing-funnel-friction-bi',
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

    const nextPayload: F69PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the BI snapshot and retry'
            : 'Signing funnel BI snapshot not found',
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

  const deleteFunnelSnapshot = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F69ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Signing funnel BI snapshot not found or already deleted',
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

  const formatSseForFunnelSnapshot = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F69ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getFunnelSnapshot(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F69PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F69_EVENT_TYPE,
        source: '/api/v2/documenso/signing-funnel-friction-bi',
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
    createFunnelSnapshot,
    getFunnelSnapshot,
    listFunnelSnapshots,
    updateFunnelSnapshot,
    deleteFunnelSnapshot,
    formatSseForFunnelSnapshot,
  };
};
