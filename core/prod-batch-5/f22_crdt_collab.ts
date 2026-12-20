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

export const F22_FEATURE_CODE = 'R33-F22';
export const F22_EVENT_TYPE = 'com.signet.r33.r11_crdt_multiplayer_co_editing_presence.v1';

export const f22PresencePeerSchema = z.object({
  peerId: z.string().min(1).max(64),
  displayName: z.string().min(1).max(120),
  cursorPage: z.number().int().positive(),
  activeFieldId: z.string().max(128).optional(),
});

export const f22CreateSchema = z.object({
  documentId: z.string().min(1).max(128),
  localStateVector: z.record(z.string().min(1), z.number().int().nonnegative()),
  incomingStateVector: z.record(z.string().min(1), z.number().int().nonnegative()),
  deltaUpdateBase64: z.string().min(4).max(16384),
  activePeers: z.array(f22PresencePeerSchema).min(1).max(50),
  propagationLatencyMs: z.number().nonnegative().default(18),
});

export const f22UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['SYNCED', 'COMPACTING', 'CONFLICT_RESOLVED', 'CLOSED']),
  incomingStateVector: z.record(z.string().min(1), z.number().int().nonnegative()).optional(),
  note: z.string().max(512).optional(),
});

export type F22CreateInput = z.infer<typeof f22CreateSchema>;
export type F22UpdateInput = z.infer<typeof f22UpdateSchema>;

export type F22PayloadState = {
  documentId: string;
  mergedStateVector: Record<string, number>;
  deltaUpdateDigestHex: string;
  activePeers: z.infer<typeof f22PresencePeerSchema>[];
  propagationLatencyMs: number;
  withinSla: boolean;
  snapshotAttestationHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F22ServiceResult<TData> =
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

export const mergeCrdtStateVectors = (
  left: Readonly<Record<string, number>>,
  right: Readonly<Record<string, number>>,
): Record<string, number> => {
  const keys = Array.from(new Set([...Object.keys(left), ...Object.keys(right)])).sort();
  const merged: Record<string, number> = {};

  for (const key of keys) {
    const a = left[key] ?? 0;
    const b = right[key] ?? 0;
    merged[key] = Math.max(a, b);
  }

  return merged;
};

export const createF22CrdtCollabService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createSnapshot = async (
    principal: ProdPrincipal,
    rawInput: F22CreateInput,
    idempotencyKey: string,
  ): Promise<
    F22ServiceResult<{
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
        message: 'CRDT collaboration service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for CRDT snapshot sync',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const mergedStateVector = mergeCrdtStateVectors(rawInput.localStateVector, rawInput.incomingStateVector);
    const deltaUpdateDigestHex = computePayloadHash(rawInput.deltaUpdateBase64);
    const withinSla = rawInput.propagationLatencyMs < 40;
    const requestHash = computePayloadHash({
      documentId: rawInput.documentId,
      mergedStateVector,
      deltaUpdateDigestHex,
      activePeers: rawInput.activePeers,
    });

    const snapshotAttestationHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.documentId}:${deltaUpdateDigestHex}:${requestHash}`,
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
      type: F22_EVENT_TYPE,
      source: '/api/v2/documenso/crdt-collab',
      subject: rawInput.documentId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        documentId: rawInput.documentId,
        peerCount: rawInput.activePeers.length,
        mergedStateVector,
        withinSla,
        snapshotAttestationHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F22PayloadState = {
      documentId: rawInput.documentId,
      mergedStateVector,
      deltaUpdateDigestHex,
      activePeers: rawInput.activePeers,
      propagationLatencyMs: rawInput.propagationLatencyMs,
      withinSla,
      snapshotAttestationHex,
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
          message: 'Idempotency-Key was already used with a different CRDT snapshot payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F22PayloadState>;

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

  const getSnapshot = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F22ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'CRDT snapshot not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F22PayloadState>;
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

  const listSnapshots = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F22ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateSnapshot = async (
    principal: ProdPrincipal,
    id: string,
    input: F22UpdateInput,
  ): Promise<
    F22ServiceResult<{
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
        message: 'CRDT snapshot not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F22PayloadState;
    const nextMerged = input.incomingStateVector
      ? mergeCrdtStateVectors(prevPayload.mergedStateVector ?? {}, input.incomingStateVector)
      : prevPayload.mergedStateVector;

    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash({ status: input.status, nextMerged, note: input.note }),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F22_EVENT_TYPE,
      source: '/api/v2/documenso/crdt-collab',
      subject: existing.id,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        fromStatus: existing.status,
        toStatus: input.status,
        version: input.expectedVersion + 1,
        mergedStateVector: nextMerged,
        auditChecksum: nextAuditChecksum,
      },
    });

    const nextPayload: F22PayloadState = {
      ...prevPayload,
      mergedStateVector: nextMerged,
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
            ? 'Optimistic lock version mismatch; refresh the CRDT snapshot and retry'
            : 'CRDT snapshot not found',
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

  const deleteSnapshot = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F22ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'CRDT snapshot not found or already deleted',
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

  const formatSseForSnapshot = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F22ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getSnapshot(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F22PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F22_EVENT_TYPE,
        source: '/api/v2/documenso/crdt-collab',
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
    createSnapshot,
    getSnapshot,
    listSnapshots,
    updateSnapshot,
    deleteSnapshot,
    formatSseForSnapshot,
  };
};
