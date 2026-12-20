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
  type DagNodeInput,
  formatCloudEventSse,
  hmacSha256Hex,
  measureServerLatencyMs,
  validateBoundedDag,
  verifyAuditChain,
} from '../prod-batch-1/shared_primitives';
import type { ProdPrincipal } from '../prod-foundation/prod_auth_guard';

export const F73_FEATURE_CODE = 'R33-F73';
export const F73_EVENT_TYPE = 'com.signet.r33.r03_event_driven_clm_workflow_bus.v1';

export const f73EdgeSchema = z.object({
  from: z.string().min(2).max(64),
  to: z.string().min(2).max(64),
});

export const f73CreateSchema = z.object({
  workflowName: z.string().min(2).max(128),
  triggerEventType: z.string().min(3).max(128),
  sinkWebhookUrl: z.string().url(),
  nodes: z.array(z.string().min(2).max(64)).min(1).max(50),
  edges: z.array(f73EdgeSchema).max(100),
});

export const f73UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['BUS_ACTIVE', 'PAUSED', 'DLQ_ALERT', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F73Edge = z.infer<typeof f73EdgeSchema>;
export type F73CreateInput = z.infer<typeof f73CreateSchema>;
export type F73UpdateInput = z.infer<typeof f73UpdateSchema>;

export type F73PayloadState = {
  workflowName: string;
  triggerEventType: string;
  sinkWebhookUrl: string;
  nodes: string[];
  edges: F73Edge[];
  topologicalOrder: string[];
  workflowBusDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F73ServiceResult<TData> =
  | {
      ok: true;
      status: 200 | 201;
      data: TData;
      latencyMs: number;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409 | 429 | 503;
      code: string;
      message: string;
      latencyMs: number;
    };

export const validateClmWorkflowBusTopology = (input: {
  sinkWebhookUrl: string;
  nodes: readonly string[];
  edges: readonly F73Edge[];
}): { ok: true; topologicalOrder: string[] } | { ok: false; status: 400; code: string; message: string } => {
  if (!input.sinkWebhookUrl.startsWith('https://')) {
    return {
      ok: false,
      status: 400,
      code: 'INSECURE_SINK_WEBHOOK_URL',
      message: 'Sink webhook URL must use the https:// scheme',
    };
  }

  const nodeSet = new Set(input.nodes);
  const depsByNode = new Map<string, string[]>();

  for (const nodeId of input.nodes) {
    depsByNode.set(nodeId, []);
  }

  for (const edge of input.edges) {
    if (!nodeSet.has(edge.from) || !nodeSet.has(edge.to)) {
      return {
        ok: false,
        status: 400,
        code: 'WORKFLOW_BUS_INVALID_REFERENCE',
        message: `Workflow bus edge (${edge.from} -> ${edge.to}) references a node outside the declared nodes list`,
      };
    }
    depsByNode.get(edge.to)?.push(edge.from);
  }

  const dagNodes: DagNodeInput[] = input.nodes.map((nodeId) => ({
    id: nodeId,
    dependsOn: depsByNode.get(nodeId) ?? [],
  }));

  const dagResult = validateBoundedDag(dagNodes, {
    maxNodes: 50,
    maxDepth: 50,
    maxEdges: 100,
  });

  if (!dagResult.ok) {
    return {
      ok: false,
      status: 400,
      code: dagResult.code === 'DAG_CYCLE_DETECTED' ? 'WORKFLOW_BUS_CYCLE_DETECTED' : dagResult.code,
      message:
        dagResult.code === 'DAG_CYCLE_DETECTED'
          ? 'CLM workflow bus topology contains a cycle and failed topological validation'
          : dagResult.message,
    };
  }

  return {
    ok: true,
    topologicalOrder: dagResult.orderedIds,
  };
};

export const createF73ClmWorkflowBusService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createWorkflowBus = async (
    principal: ProdPrincipal,
    rawInput: F73CreateInput,
    idempotencyKey: string,
  ): Promise<
    F73ServiceResult<{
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
        message: 'Event-driven CLM workflow bus service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for CLM workflow bus service',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const topologyCheck = validateClmWorkflowBusTopology({
      sinkWebhookUrl: rawInput.sinkWebhookUrl,
      nodes: rawInput.nodes,
      edges: rawInput.edges,
    });
    if (!topologyCheck.ok) {
      return {
        ok: false,
        status: topologyCheck.status,
        code: topologyCheck.code,
        message: topologyCheck.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const requestHash = computePayloadHash(rawInput);
    const workflowBusDigestHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.workflowName}:${rawInput.triggerEventType}:${rawInput.sinkWebhookUrl}:${topologyCheck.topologicalOrder.join(',')}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'BUS_ACTIVE',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F73_EVENT_TYPE,
      source: '/api/v2/documenso/clm-workflow-bus',
      subject: rawInput.workflowName,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        workflowName: rawInput.workflowName,
        triggerEventType: rawInput.triggerEventType,
        sinkWebhookUrl: rawInput.sinkWebhookUrl,
        topologicalOrder: topologyCheck.topologicalOrder,
        workflowBusDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F73PayloadState = {
      workflowName: rawInput.workflowName,
      triggerEventType: rawInput.triggerEventType,
      sinkWebhookUrl: rawInput.sinkWebhookUrl,
      nodes: [...rawInput.nodes],
      edges: [...rawInput.edges],
      topologicalOrder: topologyCheck.topologicalOrder,
      workflowBusDigestHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'BUS_ACTIVE',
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
          message: 'Idempotency-Key was already used with a different CLM workflow bus payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F73PayloadState>;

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

  const getWorkflowBus = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F73ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'CLM workflow bus not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F73PayloadState>;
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

  const listWorkflowBuses = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F73ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateWorkflowBus = async (
    principal: ProdPrincipal,
    id: string,
    input: F73UpdateInput,
  ): Promise<
    F73ServiceResult<{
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
        message: 'CLM workflow bus not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F73PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F73_EVENT_TYPE,
      source: '/api/v2/documenso/clm-workflow-bus',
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

    const nextPayload: F73PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the CLM workflow bus and retry'
            : 'CLM workflow bus not found',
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

  const deleteWorkflowBus = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F73ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'CLM workflow bus not found or already deleted',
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

  const formatSseForWorkflowBus = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F73ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getWorkflowBus(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F73PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F73_EVENT_TYPE,
        source: '/api/v2/documenso/clm-workflow-bus',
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
    createWorkflowBus,
    getWorkflowBus,
    listWorkflowBuses,
    updateWorkflowBus,
    deleteWorkflowBus,
    formatSseForWorkflowBus,
  };
};
