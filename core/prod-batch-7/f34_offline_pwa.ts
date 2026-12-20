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

export const F34_FEATURE_CODE = 'R33-F34';
export const F34_EVENT_TYPE = 'com.signet.r33.offline_first_responsive_pwa_push_alerts.v1';

export const f34QueuedMutationSchema = z.object({
  mutationId: z.string().min(1).max(128),
  seq: z.number().int().min(1),
  op: z.enum(['SIGN_FIELD', 'ADD_COMMENT', 'ACK_PUSH']),
});

export const f34CreateSchema = z.object({
  deviceId: z.string().min(1).max(128),
  lastSyncedSeq: z.number().int().nonnegative(),
  queuedMutations: z.array(f34QueuedMutationSchema).min(1).max(100),
  lighthousePwaScore: z.number().min(0).max(100).default(97),
});

export const f34UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['SYNCED', 'CONFLICT_QUEUED', 'PUSH_SENT', 'REVOKED']),
  note: z.string().max(512).optional(),
});

export type F34QueuedMutation = z.infer<typeof f34QueuedMutationSchema>;
export type F34CreateInput = z.infer<typeof f34CreateSchema>;
export type F34UpdateInput = z.infer<typeof f34UpdateSchema>;

export type F34ReconciliationResult = {
  lastSyncedSeq: number;
  nextCursorSeq: number;
  acceptedMutations: F34QueuedMutation[];
  droppedDuplicateCount: number;
  droppedStaleCount: number;
};

export type F34PayloadState = {
  deviceId: string;
  lastSyncedSeq: number;
  reconciliation: F34ReconciliationResult;
  lighthousePwaScore: number;
  withinPwaSla: boolean;
  cursorSignatureHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F34ServiceResult<TData> =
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

export const reconcileOfflineMutations = (
  lastSyncedSeq: number,
  queuedMutations: readonly F34QueuedMutation[],
): F34ReconciliationResult => {
  const seenMutationIds = new Set<string>();
  const acceptedMutations: F34QueuedMutation[] = [];
  let droppedDuplicateCount = 0;
  let droppedStaleCount = 0;

  for (const mutation of queuedMutations) {
    if (seenMutationIds.has(mutation.mutationId)) {
      droppedDuplicateCount += 1;
      continue;
    }

    seenMutationIds.add(mutation.mutationId);

    if (mutation.seq <= lastSyncedSeq) {
      droppedStaleCount += 1;
      continue;
    }

    acceptedMutations.push(mutation);
  }

  acceptedMutations.sort((a, b) => a.seq - b.seq);

  const lastAccepted = acceptedMutations[acceptedMutations.length - 1];
  const nextCursorSeq = lastAccepted ? lastAccepted.seq : lastSyncedSeq;

  return {
    lastSyncedSeq,
    nextCursorSeq,
    acceptedMutations,
    droppedDuplicateCount,
    droppedStaleCount,
  };
};

export const createF34OfflinePwaService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createSyncCursor = async (
    principal: ProdPrincipal,
    rawInput: F34CreateInput,
    idempotencyKey: string,
  ): Promise<
    F34ServiceResult<{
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
        message: 'Offline PWA sync service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for offline PWA sync',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const reconciliation = reconcileOfflineMutations(rawInput.lastSyncedSeq, rawInput.queuedMutations);
    const withinPwaSla = rawInput.lighthousePwaScore >= 95;
    const requestHash = computePayloadHash({
      deviceId: rawInput.deviceId,
      lastSyncedSeq: rawInput.lastSyncedSeq,
      nextCursorSeq: reconciliation.nextCursorSeq,
      acceptedMutationIds: reconciliation.acceptedMutations.map((item) => item.mutationId),
    });

    const cursorSignatureHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.deviceId}:${reconciliation.nextCursorSeq}:${requestHash}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'SYNCED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F34_EVENT_TYPE,
      source: '/api/v2/documenso/offline-pwa',
      subject: rawInput.deviceId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        deviceId: rawInput.deviceId,
        lastSyncedSeq: rawInput.lastSyncedSeq,
        nextCursorSeq: reconciliation.nextCursorSeq,
        acceptedCount: reconciliation.acceptedMutations.length,
        droppedDuplicateCount: reconciliation.droppedDuplicateCount,
        withinPwaSla,
        cursorSignatureHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F34PayloadState = {
      deviceId: rawInput.deviceId,
      lastSyncedSeq: rawInput.lastSyncedSeq,
      reconciliation,
      lighthousePwaScore: rawInput.lighthousePwaScore,
      withinPwaSla,
      cursorSignatureHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'SYNCED',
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
          message: 'Idempotency-Key was already used with a different offline PWA sync payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F34PayloadState>;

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

  const getSyncCursor = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F34ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Offline PWA sync cursor record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F34PayloadState>;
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

  const listSyncCursors = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F34ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateSyncCursor = async (
    principal: ProdPrincipal,
    id: string,
    input: F34UpdateInput,
  ): Promise<
    F34ServiceResult<{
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
        message: 'Offline PWA sync cursor record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F34PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F34_EVENT_TYPE,
      source: '/api/v2/documenso/offline-pwa',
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

    const nextPayload: F34PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the sync cursor record and retry'
            : 'Offline PWA sync cursor record not found',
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

  const deleteSyncCursor = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F34ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Offline PWA sync cursor record not found or already deleted',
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

  const formatSseForSyncCursor = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F34ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getSyncCursor(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F34PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F34_EVENT_TYPE,
        source: '/api/v2/documenso/offline-pwa',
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
    createSyncCursor,
    getSyncCursor,
    listSyncCursors,
    updateSyncCursor,
    deleteSyncCursor,
    formatSseForSyncCursor,
  };
};
