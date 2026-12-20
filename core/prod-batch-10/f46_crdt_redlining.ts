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

export const F46_FEATURE_CODE = 'R33-F46';
export const F46_EVENT_TYPE = 'com.signet.r33.r11_pre_sign_crdt_clause_redlining.v1';

export const f46RedlineOpSchema = z.object({
  clauseId: z.string().min(1).max(64),
  opType: z.enum(['INSERT', 'DELETE', 'REPLACE']),
  astSchemaVersion: z.string().min(1).max(32),
  syncLatencyMs: z.number().nonnegative(),
});

export const f46CreateSchema = z.object({
  envelopeId: z.string().min(2).max(128),
  lockedAstSchemaVersion: z.string().min(1).max(32).default('r11-ast-v2'),
  operations: z.array(f46RedlineOpSchema).min(1).max(200),
  r01FinalizeRequested: z.boolean().default(false),
});

export const f46UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['REDLINING', 'LOCKED_FOR_R01_PDF', 'APPROVED', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F46CreateInput = z.infer<typeof f46CreateSchema>;
export type F46UpdateInput = z.infer<typeof f46UpdateSchema>;

export type F46PayloadState = {
  envelopeId: string;
  lockedAstSchemaVersion: string;
  operationCount: number;
  r01FinalizeRequested: boolean;
  maxSyncLatencyMs: number;
  withinSyncSla: boolean;
  revisionHashHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F46ServiceResult<TData> =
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

export const validateLockedAstRedlineOps = (
  lockedAstSchemaVersion: string,
  operations: readonly z.infer<typeof f46RedlineOpSchema>[],
):
  | { ok: true; maxSyncLatencyMs: number; withinSyncSla: boolean }
  | { ok: false; code: 'AST_SCHEMA_DRIFT_DETECTED'; driftedClauseIds: string[] } => {
  const driftedClauseIds: string[] = [];
  let maxSyncLatencyMs = 0;

  for (const op of operations) {
    if (op.astSchemaVersion !== lockedAstSchemaVersion) {
      driftedClauseIds.push(op.clauseId);
    }

    if (op.syncLatencyMs > maxSyncLatencyMs) {
      maxSyncLatencyMs = op.syncLatencyMs;
    }
  }

  if (driftedClauseIds.length > 0) {
    return {
      ok: false,
      code: 'AST_SCHEMA_DRIFT_DETECTED',
      driftedClauseIds,
    };
  }

  return {
    ok: true,
    maxSyncLatencyMs,
    withinSyncSla: maxSyncLatencyMs < 60,
  };
};

export const createF46CrdtRedliningService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createRedlineSession = async (
    principal: ProdPrincipal,
    rawInput: F46CreateInput,
    idempotencyKey: string,
  ): Promise<
    F46ServiceResult<{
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
        message: 'CRDT clause redlining is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for CRDT clause redlining sessions',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const astValidation = validateLockedAstRedlineOps(rawInput.lockedAstSchemaVersion, rawInput.operations);
    if (!astValidation.ok) {
      return {
        ok: false,
        status: 400,
        code: astValidation.code,
        message: `AST schema drift detected on clauses: ${astValidation.driftedClauseIds.join(', ')}`,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const initialStatus = rawInput.r01FinalizeRequested ? 'LOCKED_FOR_R01_PDF' : 'REDLINING';

    const requestHash = computePayloadHash({
      envelopeId: rawInput.envelopeId,
      lockedAstSchemaVersion: rawInput.lockedAstSchemaVersion,
      operations: rawInput.operations,
      r01FinalizeRequested: rawInput.r01FinalizeRequested,
    });

    const revisionHashHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.envelopeId}:${rawInput.lockedAstSchemaVersion}:${requestHash}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: initialStatus,
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F46_EVENT_TYPE,
      source: '/api/v2/documenso/crdt-redlining',
      subject: `${rawInput.envelopeId}:${rawInput.lockedAstSchemaVersion}`,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        envelopeId: rawInput.envelopeId,
        lockedAstSchemaVersion: rawInput.lockedAstSchemaVersion,
        operationCount: rawInput.operations.length,
        r01FinalizeRequested: rawInput.r01FinalizeRequested,
        maxSyncLatencyMs: astValidation.maxSyncLatencyMs,
        withinSyncSla: astValidation.withinSyncSla,
        revisionHashHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F46PayloadState = {
      envelopeId: rawInput.envelopeId,
      lockedAstSchemaVersion: rawInput.lockedAstSchemaVersion,
      operationCount: rawInput.operations.length,
      r01FinalizeRequested: rawInput.r01FinalizeRequested,
      maxSyncLatencyMs: astValidation.maxSyncLatencyMs,
      withinSyncSla: astValidation.withinSyncSla,
      revisionHashHex,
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
          message: 'Idempotency-Key was already used with a different CRDT redlining payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F46PayloadState>;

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

  const getRedlineSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F46ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'CRDT clause redlining session not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F46PayloadState>;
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

  const listRedlineSessions = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F46ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateRedlineSession = async (
    principal: ProdPrincipal,
    id: string,
    input: F46UpdateInput,
  ): Promise<
    F46ServiceResult<{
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
        message: 'CRDT clause redlining session not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F46PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F46_EVENT_TYPE,
      source: '/api/v2/documenso/crdt-redlining',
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

    const nextPayload: F46PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the redlining session and retry'
            : 'CRDT clause redlining session not found',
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

  const deleteRedlineSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F46ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'CRDT clause redlining session not found or already deleted',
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

  const formatSseForRedlineSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F46ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getRedlineSession(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F46PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F46_EVENT_TYPE,
        source: '/api/v2/documenso/crdt-redlining',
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
    createRedlineSession,
    getRedlineSession,
    listRedlineSessions,
    updateRedlineSession,
    deleteRedlineSession,
    formatSseForRedlineSession,
  };
};
