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

export const F28_FEATURE_CODE = 'R33-F28';
export const F28_EVENT_TYPE = 'com.signet.r33.r42_lightrag_multi_hop_context_enrichment.v1';

export const f28GraphEdgeSchema = z.object({
  fromEntity: z.string().min(1).max(128),
  relation: z.string().min(1).max(64),
  toEntity: z.string().min(1).max(128),
  weight: z.number().min(0).max(1).default(1),
});

export const f28CreateSchema = z.object({
  seedEntity: z.string().min(1).max(128),
  maxHops: z.number().int().min(1).max(3).default(2),
  edges: z.array(f28GraphEdgeSchema).min(1).max(100),
  queryLatencyMs: z.number().nonnegative().default(85),
});

export const f28UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['INDEXED', 'REBUILDING', 'STALE', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F28CreateInput = z.infer<typeof f28CreateSchema>;
export type F28UpdateInput = z.infer<typeof f28UpdateSchema>;

export type F28HopResult = {
  seedEntity: string;
  reachableEntities: string[];
  traversedEdges: z.infer<typeof f28GraphEdgeSchema>[];
  hopDepthReached: number;
};

export type F28PayloadState = {
  seedEntity: string;
  maxHops: number;
  enrichment: F28HopResult;
  queryLatencyMs: number;
  withinSla: boolean;
  graphDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F28ServiceResult<TData> =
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

export const traverseLightRagNeighborhood = (
  seedEntity: string,
  edges: readonly z.infer<typeof f28GraphEdgeSchema>[],
  maxHops: number,
): F28HopResult => {
  const visited = new Set<string>([seedEntity]);
  const traversedEdges: z.infer<typeof f28GraphEdgeSchema>[] = [];
  let frontier = [seedEntity];
  let hopDepthReached = 0;

  for (let hop = 1; hop <= maxHops; hop += 1) {
    const nextFrontier: string[] = [];

    for (const node of frontier) {
      for (const edge of edges) {
        if (edge.fromEntity === node) {
          traversedEdges.push(edge);
          if (!visited.has(edge.toEntity)) {
            visited.add(edge.toEntity);
            nextFrontier.push(edge.toEntity);
          }
        }
      }
    }

    if (nextFrontier.length === 0) {
      break;
    }

    hopDepthReached = hop;
    frontier = nextFrontier;
  }

  return {
    seedEntity,
    reachableEntities: Array.from(visited).sort(),
    traversedEdges,
    hopDepthReached,
  };
};

export const createF28LightRagGraphService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createGraphEnrichment = async (
    principal: ProdPrincipal,
    rawInput: F28CreateInput,
    idempotencyKey: string,
  ): Promise<
    F28ServiceResult<{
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
        message: 'LightRAG graph enrichment service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for LightRAG graph enrichment',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const enrichment = traverseLightRagNeighborhood(rawInput.seedEntity, rawInput.edges, rawInput.maxHops);
    const withinSla = rawInput.queryLatencyMs < 200;
    const requestHash = computePayloadHash({
      seedEntity: rawInput.seedEntity,
      maxHops: rawInput.maxHops,
      reachableEntities: enrichment.reachableEntities,
    });

    const graphDigestHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.seedEntity}:${requestHash}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'INDEXED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F28_EVENT_TYPE,
      source: '/api/v2/documenso/lightrag-graph',
      subject: rawInput.seedEntity,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        seedEntity: rawInput.seedEntity,
        reachableCount: enrichment.reachableEntities.length,
        hopDepthReached: enrichment.hopDepthReached,
        withinSla,
        graphDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F28PayloadState = {
      seedEntity: rawInput.seedEntity,
      maxHops: rawInput.maxHops,
      enrichment,
      queryLatencyMs: rawInput.queryLatencyMs,
      withinSla,
      graphDigestHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'INDEXED',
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
          message: 'Idempotency-Key was already used with a different LightRAG graph payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F28PayloadState>;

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

  const getGraphEnrichment = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F28ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'LightRAG graph entity record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F28PayloadState>;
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

  const listGraphEnrichments = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F28ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateGraphEnrichment = async (
    principal: ProdPrincipal,
    id: string,
    input: F28UpdateInput,
  ): Promise<
    F28ServiceResult<{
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
        message: 'LightRAG graph entity record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F28PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F28_EVENT_TYPE,
      source: '/api/v2/documenso/lightrag-graph',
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

    const nextPayload: F28PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the graph record and retry'
            : 'LightRAG graph entity record not found',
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

  const deleteGraphEnrichment = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F28ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'LightRAG graph entity record not found or already deleted',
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

  const formatSseForGraphEnrichment = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F28ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getGraphEnrichment(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F28PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F28_EVENT_TYPE,
        source: '/api/v2/documenso/lightrag-graph',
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
    createGraphEnrichment,
    getGraphEnrichment,
    listGraphEnrichments,
    updateGraphEnrichment,
    deleteGraphEnrichment,
    formatSseForGraphEnrichment,
  };
};
