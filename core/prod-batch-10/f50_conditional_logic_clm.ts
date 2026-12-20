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

export const F50_FEATURE_CODE = 'R33-F50';
export const F50_EVENT_TYPE = 'com.signet.r33.conditional_logic_calculated_clm.v1';

export const f50RuleNodeSchema = z.object({
  fieldId: z.string().min(1).max(64),
  dependsOn: z.array(z.string().min(1).max(64)).max(20).default([]),
  operation: z.enum(['CONSTANT', 'SUM', 'MULTIPLY', 'VISIBLE_IF_GT']),
  constantValue: z.number().optional(),
  threshold: z.number().optional(),
});

export const f50CreateSchema = z.object({
  envelopeId: z.string().min(2).max(128),
  rules: z.array(f50RuleNodeSchema).min(1).max(100),
  seedValues: z.record(z.string(), z.number()).default({}),
});

export const f50UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['EVALUATED', 'RERENDER_REQUESTED', 'LOCKED', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F50CreateInput = z.infer<typeof f50CreateSchema>;
export type F50UpdateInput = z.infer<typeof f50UpdateSchema>;

export type F50PayloadState = {
  envelopeId: string;
  evaluationOrder: string[];
  computedValues: Record<string, number>;
  visibilityMap: Record<string, boolean>;
  withinEvalSla: boolean;
  parityChecksumHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F50ServiceResult<TData> =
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

const validateClmRuleDag = (
  nodes: readonly { id: string; dependsOn: readonly string[] }[],
): { valid: true; order: string[] } | { valid: false; cycleNodes: string[] } => {
  const idSet = new Set(nodes.map((n) => n.id));
  const inDegree = new Map<string, number>();
  const adjacency = new Map<string, string[]>();

  for (const node of nodes) {
    inDegree.set(node.id, 0);
    adjacency.set(node.id, []);
  }

  for (const node of nodes) {
    for (const dep of node.dependsOn) {
      if (!idSet.has(dep)) {
        continue;
      }
      adjacency.get(dep)?.push(node.id);
      inDegree.set(node.id, (inDegree.get(node.id) ?? 0) + 1);
    }
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) {
      queue.push(id);
    }
  }

  const order: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) {
      break;
    }
    order.push(current);
    for (const next of adjacency.get(current) ?? []) {
      const updated = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, updated);
      if (updated === 0) {
        queue.push(next);
      }
    }
  }

  if (order.length !== nodes.length) {
    const visited = new Set(order);
    const cycleNodes = nodes.filter((n) => !visited.has(n.id)).map((n) => n.id);
    return { valid: false, cycleNodes };
  }

  return { valid: true, order };
};

export const evaluateConditionalClmDag = (
  rules: readonly z.infer<typeof f50RuleNodeSchema>[],
  seedValues: Record<string, number>,
):
  | {
      ok: true;
      evaluationOrder: string[];
      computedValues: Record<string, number>;
      visibilityMap: Record<string, boolean>;
    }
  | {
      ok: false;
      code: 'CYCLIC_RULE_DAG';
      cycleNodes: string[];
    } => {
  const dagNodes = rules.map((r) => ({
    id: r.fieldId,
    dependsOn: r.dependsOn,
  }));
  const dagResult = validateClmRuleDag(dagNodes);
  if (!dagResult.valid) {
    return {
      ok: false,
      code: 'CYCLIC_RULE_DAG',
      cycleNodes: dagResult.cycleNodes,
    };
  }

  const ruleMap = new Map(rules.map((r) => [r.fieldId, r]));
  const computedValues: Record<string, number> = { ...seedValues };
  const visibilityMap: Record<string, boolean> = {};

  for (const fieldId of dagResult.order) {
    const rule = ruleMap.get(fieldId);
    if (!rule) {
      continue;
    }

    const depNums = rule.dependsOn.map((dep) => computedValues[dep] ?? 0);
    if (rule.operation === 'CONSTANT') {
      computedValues[fieldId] = rule.constantValue ?? computedValues[fieldId] ?? 0;
      visibilityMap[fieldId] = true;
    } else if (rule.operation === 'SUM') {
      computedValues[fieldId] = depNums.reduce((acc, v) => acc + v, rule.constantValue ?? 0);
      visibilityMap[fieldId] = true;
    } else if (rule.operation === 'MULTIPLY') {
      const base = depNums.length > 0 ? depNums.reduce((acc, v) => acc * v, 1) : 1;
      computedValues[fieldId] = base * (rule.constantValue ?? 1);
      visibilityMap[fieldId] = true;
    } else {
      const sourceVal = depNums[0] ?? 0;
      const visible = sourceVal > (rule.threshold ?? 0);
      computedValues[fieldId] = visible ? 1 : 0;
      visibilityMap[fieldId] = visible;
    }
  }

  return {
    ok: true,
    evaluationOrder: dagResult.order,
    computedValues,
    visibilityMap,
  };
};

export const createF50ConditionalLogicClmService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const evaluateRuleSet = async (
    principal: ProdPrincipal,
    rawInput: F50CreateInput,
    idempotencyKey: string,
  ): Promise<
    F50ServiceResult<{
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
        message: 'Conditional CLM evaluation engine is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for conditional CLM evaluation',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const evalStart = performance.now();
    const evalResult = evaluateConditionalClmDag(rawInput.rules, rawInput.seedValues);
    const evalLatencyMs = measureServerLatencyMs(evalStart);

    if (!evalResult.ok) {
      return {
        ok: false,
        status: 400,
        code: evalResult.code,
        message: `Cyclic CLM formula dependency detected among fields: ${evalResult.cycleNodes.join(', ')}`,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const withinEvalSla = evalLatencyMs < 10;
    const requestHash = computePayloadHash({
      envelopeId: rawInput.envelopeId,
      rules: rawInput.rules,
      seedValues: rawInput.seedValues,
    });

    const parityChecksumHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.envelopeId}:${JSON.stringify(evalResult.computedValues)}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'EVALUATED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F50_EVENT_TYPE,
      source: '/api/v2/documenso/conditional-logic-clm',
      subject: rawInput.envelopeId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        envelopeId: rawInput.envelopeId,
        evaluationOrder: evalResult.evaluationOrder,
        withinEvalSla,
        parityChecksumHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F50PayloadState = {
      envelopeId: rawInput.envelopeId,
      evaluationOrder: evalResult.evaluationOrder,
      computedValues: evalResult.computedValues,
      visibilityMap: evalResult.visibilityMap,
      withinEvalSla,
      parityChecksumHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'EVALUATED',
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
          message: 'Idempotency-Key was already used with a different conditional CLM payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F50PayloadState>;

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

  const getRuleSet = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F50ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Conditional CLM rule record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F50PayloadState>;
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

  const listRuleSets = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F50ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateRuleSet = async (
    principal: ProdPrincipal,
    id: string,
    input: F50UpdateInput,
  ): Promise<
    F50ServiceResult<{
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
        message: 'Conditional CLM rule record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F50PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F50_EVENT_TYPE,
      source: '/api/v2/documenso/conditional-logic-clm',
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

    const nextPayload: F50PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the conditional CLM record and retry'
            : 'Conditional CLM rule record not found',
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

  const deleteRuleSet = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F50ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Conditional CLM rule record not found or already deleted',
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

  const formatSseForRuleSet = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F50ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getRuleSet(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F50PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F50_EVENT_TYPE,
        source: '/api/v2/documenso/conditional-logic-clm',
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
    evaluateRuleSet,
    getRuleSet,
    listRuleSets,
    updateRuleSet,
    deleteRuleSet,
    formatSseForRuleSet,
  };
};
