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

export const F49_FEATURE_CODE = 'R33-F49';
export const F49_EVENT_TYPE = 'com.signet.r33.completed_only_embedded_signing_sdk.v1';

export const f49CreateSchema = z.object({
  envelopeId: z.string().min(2).max(128),
  allowedOrigin: z.string().url(),
  tokenTtlSeconds: z.number().int().positive().default(900),
  bundleSizeKb: z.number().positive().default(28),
  loadLatencyMs: z.number().nonnegative().default(180),
  envelopeOutcome: z.enum(['PENDING', 'COMPLETED', 'CANCELED']).default('PENDING'),
});

export const f49UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['SESSION_ISSUED', 'COMPLETED_BILLED', 'CANCELED_UNBILLED', 'REVOKED']),
  note: z.string().max(512).optional(),
});

export type F49CreateInput = z.infer<typeof f49CreateSchema>;
export type F49UpdateInput = z.infer<typeof f49UpdateSchema>;

export type F49InitialStatus = 'SESSION_ISSUED' | 'COMPLETED_BILLED' | 'CANCELED_UNBILLED';

export type F49PayloadState = {
  envelopeId: string;
  allowedOrigin: string;
  tokenTtlSeconds: number;
  bundleSizeKb: number;
  loadLatencyMs: number;
  envelopeOutcome: 'PENDING' | 'COMPLETED' | 'CANCELED';
  billableUnits: 0 | 1;
  withinBundleSla: boolean;
  sessionTokenDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F49ServiceResult<TData> =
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

export const evaluateEmbeddedSdkPolicy = (
  input: F49CreateInput,
):
  | {
      ok: false;
      code: 'SCOPED_JWT_TTL_EXCEEDED';
      message: string;
    }
  | {
      ok: true;
      billableUnits: 0 | 1;
      withinBundleSla: boolean;
      initialStatus: F49InitialStatus;
    } => {
  if (input.tokenTtlSeconds > 900) {
    return {
      ok: false,
      code: 'SCOPED_JWT_TTL_EXCEEDED',
      message: 'Embedded signing JWT TTL must not exceed 900 seconds (15 minutes)',
    };
  }

  const billableUnits: 0 | 1 = input.envelopeOutcome === 'COMPLETED' ? 1 : 0;
  const withinBundleSla = input.bundleSizeKb < 35 && input.loadLatencyMs < 300;
  let initialStatus: F49InitialStatus = 'SESSION_ISSUED';

  if (input.envelopeOutcome === 'COMPLETED') {
    initialStatus = 'COMPLETED_BILLED';
  } else if (input.envelopeOutcome === 'CANCELED') {
    initialStatus = 'CANCELED_UNBILLED';
  }

  return {
    ok: true,
    billableUnits,
    withinBundleSla,
    initialStatus,
  };
};

export const createF49EmbeddedSigningSdkService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createEmbeddedSession = async (
    principal: ProdPrincipal,
    rawInput: F49CreateInput,
    idempotencyKey: string,
  ): Promise<
    F49ServiceResult<{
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
        message: 'Embedded signing SDK session service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for embedded signing SDK sessions',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const policy = evaluateEmbeddedSdkPolicy(rawInput);
    if (!policy.ok) {
      return {
        ok: false,
        status: 400,
        code: policy.code,
        message: policy.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const requestHash = computePayloadHash({
      envelopeId: rawInput.envelopeId,
      allowedOrigin: rawInput.allowedOrigin,
      tokenTtlSeconds: rawInput.tokenTtlSeconds,
      bundleSizeKb: rawInput.bundleSizeKb,
      loadLatencyMs: rawInput.loadLatencyMs,
      envelopeOutcome: rawInput.envelopeOutcome,
    });

    const sessionTokenDigestHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.envelopeId}:${rawInput.allowedOrigin}:${rawInput.tokenTtlSeconds}:${rawInput.envelopeOutcome}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: policy.initialStatus,
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F49_EVENT_TYPE,
      source: '/api/v2/documenso/embedded-signing-sdk',
      subject: `${rawInput.envelopeId}:${policy.initialStatus}`,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        envelopeId: rawInput.envelopeId,
        allowedOrigin: rawInput.allowedOrigin,
        tokenTtlSeconds: rawInput.tokenTtlSeconds,
        envelopeOutcome: rawInput.envelopeOutcome,
        billableUnits: policy.billableUnits,
        withinBundleSla: policy.withinBundleSla,
        sessionTokenDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F49PayloadState = {
      envelopeId: rawInput.envelopeId,
      allowedOrigin: rawInput.allowedOrigin,
      tokenTtlSeconds: rawInput.tokenTtlSeconds,
      bundleSizeKb: rawInput.bundleSizeKb,
      loadLatencyMs: rawInput.loadLatencyMs,
      envelopeOutcome: rawInput.envelopeOutcome,
      billableUnits: policy.billableUnits,
      withinBundleSla: policy.withinBundleSla,
      sessionTokenDigestHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: policy.initialStatus,
        payloadJson: payloadState as unknown as Record<string, unknown>,
        auditChecksum: latestAuditChecksum,
        unitsConsumed: policy.billableUnits,
      });

      resilience.recordTenantSuccess(principal.tenantId);

      if (persisted.outcome === 'CONFLICT') {
        return {
          ok: false,
          status: 409,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'Idempotency-Key was already used with a different embedded signing SDK payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F49PayloadState>;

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

  const getEmbeddedSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F49ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Embedded signing SDK session not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F49PayloadState>;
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

  const listEmbeddedSessions = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F49ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateEmbeddedSession = async (
    principal: ProdPrincipal,
    id: string,
    input: F49UpdateInput,
  ): Promise<
    F49ServiceResult<{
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
        message: 'Embedded signing SDK session not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F49PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F49_EVENT_TYPE,
      source: '/api/v2/documenso/embedded-signing-sdk',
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

    const nextPayload: F49PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the embedded signing session and retry'
            : 'Embedded signing SDK session not found',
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

  const deleteEmbeddedSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F49ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Embedded signing SDK session not found or already deleted',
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

  const formatSseForEmbeddedSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F49ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getEmbeddedSession(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F49PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F49_EVENT_TYPE,
        source: '/api/v2/documenso/embedded-signing-sdk',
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
    createEmbeddedSession,
    getEmbeddedSession,
    listEmbeddedSessions,
    updateEmbeddedSession,
    deleteEmbeddedSession,
    formatSseForEmbeddedSession,
  };
};
