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

export const F55_FEATURE_CODE = 'R33-F55';
export const F55_EVENT_TYPE = 'com.signet.r33.multi_party_hybrid_parallel_seq_dag.v1';

export const f55RouteNodeSchema = z.object({
  nodeId: z.string().min(1).max(64),
  role: z.enum(['SIGNER', 'APPROVER', 'CC', 'DELEGATE', 'SIGNING_GROUP']),
  dependsOn: z.array(z.string().min(1).max(64)).max(20).default([]),
  autoEscalateAfterHours: z.number().int().min(1).max(720).default(48),
});

export const f55CreateSchema = z.object({
  envelopeId: z.string().min(2).max(128),
  nodes: z.array(f55RouteNodeSchema).min(1).max(100),
});

export const f55UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['ROUTING_ACTIVE', 'ESCALATED', 'COMPLETED', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F55CreateInput = z.infer<typeof f55CreateSchema>;
export type F55UpdateInput = z.infer<typeof f55UpdateSchema>;

export type F55PayloadState = {
  envelopeId: string;
  executionOrder: string[];
  parallelWaves: string[][];
  deadlockFree: true;
  routeDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F55ServiceResult<TData> =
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

export const planHybridRoutingDag = (
  nodes: readonly z.infer<typeof f55RouteNodeSchema>[],
):
  | { ok: true; executionOrder: string[]; parallelWaves: string[][] }
  | { ok: false; code: 'DEADLOCKED_ROUTING_DAG'; cycleNodes: string[] } => {
  const idSet = new Set(nodes.map((n) => n.nodeId));
  const inDegree = new Map<string, number>();
  const adjacency = new Map<string, string[]>();

  for (const node of nodes) {
    inDegree.set(node.nodeId, 0);
    adjacency.set(node.nodeId, []);
  }

  for (const node of nodes) {
    for (const dep of node.dependsOn) {
      if (!idSet.has(dep)) {
        continue;
      }
      adjacency.get(dep)?.push(node.nodeId);
      inDegree.set(node.nodeId, (inDegree.get(node.nodeId) ?? 0) + 1);
    }
  }

  let currentWave: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) {
      currentWave.push(id);
    }
  }

  const executionOrder: string[] = [];
  const parallelWaves: string[][] = [];

  while (currentWave.length > 0) {
    parallelWaves.push([...currentWave]);
    const nextWave: string[] = [];
    for (const nodeId of currentWave) {
      executionOrder.push(nodeId);
      for (const next of adjacency.get(nodeId) ?? []) {
        const remaining = (inDegree.get(next) ?? 0) - 1;
        inDegree.set(next, remaining);
        if (remaining === 0) {
          nextWave.push(next);
        }
      }
    }
    currentWave = nextWave;
  }

  if (executionOrder.length !== nodes.length) {
    const visited = new Set(executionOrder);
    const cycleNodes = nodes.filter((n) => !visited.has(n.nodeId)).map((n) => n.nodeId);
    return {
      ok: false,
      code: 'DEADLOCKED_ROUTING_DAG',
      cycleNodes,
    };
  }

  return {
    ok: true,
    executionOrder,
    parallelWaves,
  };
};

export const createF55HybridRoutingDagService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createRoutingDag = async (
    principal: ProdPrincipal,
    rawInput: F55CreateInput,
    idempotencyKey: string,
  ): Promise<
    F55ServiceResult<{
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
        message: 'Multi-party hybrid routing DAG engine is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for hybrid routing DAGs',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const plan = planHybridRoutingDag(rawInput.nodes);
    if (!plan.ok) {
      return {
        ok: false,
        status: 400,
        code: plan.code,
        message: `Deadlocked cyclic routing dependency detected among nodes: ${plan.cycleNodes.join(', ')}`,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const requestHash = computePayloadHash({
      envelopeId: rawInput.envelopeId,
      nodes: rawInput.nodes,
    });

    const routeDigestHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.envelopeId}:${plan.executionOrder.join(',')}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'ROUTING_ACTIVE',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F55_EVENT_TYPE,
      source: '/api/v2/documenso/hybrid-routing-dag',
      subject: rawInput.envelopeId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        envelopeId: rawInput.envelopeId,
        waveCount: plan.parallelWaves.length,
        deadlockFree: true,
        routeDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F55PayloadState = {
      envelopeId: rawInput.envelopeId,
      executionOrder: plan.executionOrder,
      parallelWaves: plan.parallelWaves,
      deadlockFree: true,
      routeDigestHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'ROUTING_ACTIVE',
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
          message: 'Idempotency-Key was already used with a different hybrid routing DAG payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F55PayloadState>;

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

  const getRoutingDag = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F55ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Hybrid routing DAG not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F55PayloadState>;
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

  const listRoutingDags = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F55ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateRoutingDag = async (
    principal: ProdPrincipal,
    id: string,
    input: F55UpdateInput,
  ): Promise<
    F55ServiceResult<{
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
        message: 'Hybrid routing DAG not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F55PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F55_EVENT_TYPE,
      source: '/api/v2/documenso/hybrid-routing-dag',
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

    const nextPayload: F55PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the hybrid routing DAG and retry'
            : 'Hybrid routing DAG not found',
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

  const deleteRoutingDag = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F55ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Hybrid routing DAG not found or already deleted',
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

  const formatSseForRoutingDag = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F55ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getRoutingDag(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F55PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F55_EVENT_TYPE,
        source: '/api/v2/documenso/hybrid-routing-dag',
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
    createRoutingDag,
    getRoutingDag,
    listRoutingDags,
    updateRoutingDag,
    deleteRoutingDag,
    formatSseForRoutingDag,
  };
};
