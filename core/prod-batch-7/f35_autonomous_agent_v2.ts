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

export const F35_FEATURE_CODE = 'R33-F35';
export const F35_EVENT_TYPE = 'com.signet.r33.self_optimizing_autonomous_domain_agent_v2.v1';

export const f35PlanStepSchema = z.object({
  id: z.string().min(1).max(64),
  action: z.string().min(1).max(160),
  dependsOn: z.array(z.string().min(1).max(64)).default([]),
});

export const f35CreateSchema = z.object({
  objective: z.string().min(4).max(400),
  maxSteps: z.number().int().min(1).max(20).default(8),
  planSteps: z.array(f35PlanStepSchema).min(1).max(20),
  sandboxSpinUpMs: z.number().nonnegative().default(620),
});

export const f35UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['PLANNED', 'EXECUTING', 'COMPLETED', 'HALTED_GUARDRAIL', 'CANCELLED']),
  note: z.string().max(512).optional(),
});

export type F35CreateInput = z.infer<typeof f35CreateSchema>;
export type F35UpdateInput = z.infer<typeof f35UpdateSchema>;

export type F35PayloadState = {
  objective: string;
  maxSteps: number;
  executionOrder: string[];
  sandboxSpinUpMs: number;
  withinSla: boolean;
  planAttestationHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F35ServiceResult<TData> =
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

const checkPlanDagAcyclic = (
  nodes: readonly string[],
  edges: readonly Array<{ from: string; to: string }>[number][],
): { acyclic: true; topologicalOrder: string[] } | { acyclic: false; cycleNodes: string[] } => {
  const inDegree = new Map<string, number>();
  const adjacency = new Map<string, string[]>();
  for (const node of nodes) {
    inDegree.set(node, 0);
    adjacency.set(node, []);
  }
  for (const edge of edges) {
    if (!inDegree.has(edge.from) || !inDegree.has(edge.to)) {
      continue;
    }
    adjacency.get(edge.from)?.push(edge.to);
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
  }
  const queue: string[] = [];
  for (const [node, deg] of inDegree.entries()) {
    if (deg === 0) {
      queue.push(node);
    }
  }
  const order: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) {
      break;
    }
    order.push(current);
    for (const neighbor of adjacency.get(current) ?? []) {
      const nextDeg = (inDegree.get(neighbor) ?? 1) - 1;
      inDegree.set(neighbor, nextDeg);
      if (nextDeg === 0) {
        queue.push(neighbor);
      }
    }
  }
  if (order.length !== nodes.length) {
    const cycleNodes = nodes.filter((n) => !order.includes(n));
    return { acyclic: false, cycleNodes };
  }
  return { acyclic: true, topologicalOrder: order };
};

export const validateBoundedAgentPlan = (
  planSteps: readonly z.infer<typeof f35PlanStepSchema>[],
  maxSteps: number,
):
  | { ok: true; topologicalOrder: string[] }
  | { ok: false; code: 'STEP_BUDGET_EXCEEDED' | 'DAG_CYCLE_DETECTED'; message: string } => {
  if (planSteps.length > maxSteps) {
    return {
      ok: false,
      code: 'STEP_BUDGET_EXCEEDED',
      message: `Plan contains ${planSteps.length} steps, exceeding bounded maxSteps=${maxSteps}`,
    };
  }

  const nodes = planSteps.map((step) => step.id);
  const edges: Array<{ from: string; to: string }> = [];
  for (const step of planSteps) {
    for (const dep of step.dependsOn) {
      edges.push({ from: dep, to: step.id });
    }
  }

  const dagCheck = checkPlanDagAcyclic(nodes, edges);
  if (!dagCheck.acyclic) {
    return {
      ok: false,
      code: 'DAG_CYCLE_DETECTED',
      message: `Autonomous plan state graph contains a cycle across nodes: ${dagCheck.cycleNodes.join(', ')}`,
    };
  }

  return {
    ok: true,
    topologicalOrder: dagCheck.topologicalOrder,
  };
};

export const createF35AutonomousAgentV2Service = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createAgentRun = async (
    principal: ProdPrincipal,
    rawInput: F35CreateInput,
    idempotencyKey: string,
  ): Promise<
    F35ServiceResult<{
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
        message: 'Autonomous agent v2 runtime is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for autonomous agent runs',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const planCheck = validateBoundedAgentPlan(rawInput.planSteps, rawInput.maxSteps);
    if (!planCheck.ok) {
      return {
        ok: false,
        status: 400,
        code: planCheck.code,
        message: planCheck.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const withinSla = rawInput.sandboxSpinUpMs < 1500;
    const requestHash = computePayloadHash({
      objective: rawInput.objective,
      maxSteps: rawInput.maxSteps,
      executionOrder: planCheck.topologicalOrder,
    });

    const planAttestationHex = hmacSha256Hex(
      `${principal.tenantId}:${requestHash}:${planCheck.topologicalOrder.join(',')}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'PLANNED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F35_EVENT_TYPE,
      source: '/api/v2/documenso/autonomous-agent-v2',
      subject: `agent-run-${requestHash.slice(0, 12)}`,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        stepCount: planCheck.topologicalOrder.length,
        withinSla,
        planAttestationHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F35PayloadState = {
      objective: rawInput.objective,
      maxSteps: rawInput.maxSteps,
      executionOrder: planCheck.topologicalOrder,
      sandboxSpinUpMs: rawInput.sandboxSpinUpMs,
      withinSla,
      planAttestationHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'PLANNED',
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
          message: 'Idempotency-Key was already used with a different autonomous agent run payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F35PayloadState>;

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

  const getAgentRun = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F35ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Autonomous agent run not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F35PayloadState>;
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

  const listAgentRuns = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F35ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateAgentRun = async (
    principal: ProdPrincipal,
    id: string,
    input: F35UpdateInput,
  ): Promise<
    F35ServiceResult<{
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
        message: 'Autonomous agent run not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F35PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F35_EVENT_TYPE,
      source: '/api/v2/documenso/autonomous-agent-v2',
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

    const nextPayload: F35PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the agent run and retry'
            : 'Autonomous agent run not found',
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

  const deleteAgentRun = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F35ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Autonomous agent run not found or already deleted',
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

  const formatSseForAgentRun = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F35ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getAgentRun(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F35PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F35_EVENT_TYPE,
        source: '/api/v2/documenso/autonomous-agent-v2',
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
    createAgentRun,
    getAgentRun,
    listAgentRuns,
    updateAgentRun,
    deleteAgentRun,
    formatSseForAgentRun,
  };
};
