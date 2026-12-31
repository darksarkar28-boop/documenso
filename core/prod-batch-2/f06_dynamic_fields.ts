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

export const F06_FEATURE_CODE = 'R33-F06';
export const F06_EVENT_TYPE = 'com.signet.r33.dynamic_conditional_calculated_fields.v1';

export const f06ConditionSchema = z.object({
  fieldKey: z.string().min(1).max(64),
  operator: z.enum(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in']),
  value: z.union([z.string().max(128), z.number(), z.boolean(), z.array(z.string().max(64)).max(16)]),
});

export const f06CalculatedFieldSchema = z.object({
  key: z.string().min(1).max(64),
  operation: z.enum(['SUM', 'SUBTRACT', 'MULTIPLY', 'MIN', 'MAX', 'PERCENTAGE']),
  operands: z.array(z.string().min(1).max(64)).min(1).max(16),
  visibilityConditions: z.array(f06ConditionSchema).max(16).default([]),
});

export const f06CreateSchema = z.object({
  templateId: z.string().min(1).max(128),
  documentId: z.string().min(1).max(128),
  fieldValues: z.record(z.string().max(64), z.union([z.number().finite(), z.string().max(256), z.boolean()])),
  calculatedFields: z.array(f06CalculatedFieldSchema).min(1).max(64),
  rankingSignals: z
    .array(
      z.object({
        fieldKey: z.string().min(1).max(64),
        lexicalRank: z.number().int().positive(),
        semanticRank: z.number().int().positive(),
      }),
    )
    .max(64)
    .refine((signals) => new Set(signals.map((signal) => signal.fieldKey)).size === signals.length, {
      message: 'Supply one lexical and semantic rank pair per field',
    })
    .default([]),
  memoryBudgetMb: z.number().int().min(16).max(512).default(128),
});

export const f06UpdateSchema = z.object({
  applyToDraft: z.literal(true).optional(),
  expectedVersion: z.number().int().positive(),
  status: z.enum(['PLANNED', 'EVALUATED', 'LOCKED', 'ARCHIVED']),
  fieldValues: z
    .record(z.string().max(64), z.union([z.number().finite(), z.string().max(256), z.boolean()]))
    .optional(),
  note: z.string().max(512).optional(),
});

export type F06CreateInput = z.infer<typeof f06CreateSchema>;
export type F06UpdateInput = z.infer<typeof f06UpdateSchema>;

export type F06EvaluatedField = {
  key: string;
  visible: boolean;
  value: number | null;
  operation: F06CreateInput['calculatedFields'][number]['operation'];
};

export type F06PayloadState = {
  appliedToDraft?: boolean;
  templateId: string;
  documentId: string;
  fieldValues: F06CreateInput['fieldValues'];
  calculatedFields: F06CreateInput['calculatedFields'];
  evaluatedFields: F06EvaluatedField[];
  reciprocalRankScores: Array<{ fieldKey: string; rrfScore: number }>;
  predicatePushdownCount: number;
  planChecksumHex: string;
  memoryBudgetMb: number;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F06ServiceResult<TData> =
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

const evaluateCondition = (
  condition: z.infer<typeof f06ConditionSchema>,
  values: F06CreateInput['fieldValues'],
): boolean => {
  const actual = values[condition.fieldKey];

  if (condition.operator === 'eq') {
    return actual === condition.value;
  }

  if (condition.operator === 'neq') {
    return actual !== condition.value;
  }

  if (condition.operator === 'gt') {
    return typeof actual === 'number' && typeof condition.value === 'number' && actual > condition.value;
  }

  if (condition.operator === 'gte') {
    return typeof actual === 'number' && typeof condition.value === 'number' && actual >= condition.value;
  }

  if (condition.operator === 'lt') {
    return typeof actual === 'number' && typeof condition.value === 'number' && actual < condition.value;
  }

  if (condition.operator === 'lte') {
    return typeof actual === 'number' && typeof condition.value === 'number' && actual <= condition.value;
  }

  if (condition.operator === 'in') {
    return Array.isArray(condition.value) && typeof actual === 'string' && condition.value.includes(actual);
  }

  return false;
};

const orderCalculations = (fields: F06CreateInput['calculatedFields'], inputs: F06CreateInput['fieldValues']) => {
  const definitions = new Map(fields.map((field) => [field.key, field]));
  const ordered: F06CreateInput['calculatedFields'] = [];
  const active = new Set<string>();
  const complete = new Set<string>();
  if (definitions.size !== fields.length) {
    throw new RangeError('Calculated field keys must be unique');
  }
  const visit = (key: string) => {
    if (complete.has(key)) {
      return;
    }
    if (active.has(key)) {
      throw new RangeError('Circular calculation or visibility condition');
    }
    const field = definitions.get(key);
    if (!field) {
      if (!Object.hasOwn(inputs, key)) {
        throw new RangeError('Unknown field in formula');
      }
      return;
    }
    if (Object.hasOwn(inputs, key) || ['__proto__', 'constructor', 'prototype'].includes(key)) {
      throw new RangeError('Formula keys cannot shadow input fields or reserved names');
    }
    if (field.operation === 'PERCENTAGE' && field.operands.length !== 2) {
      throw new RangeError('Percentage requires a base and a rate');
    }
    active.add(key);
    for (const dependency of [
      ...field.operands,
      ...field.visibilityConditions.map((condition) => condition.fieldKey),
    ]) {
      visit(dependency);
    }
    active.delete(key);
    complete.add(key);
    ordered.push(field);
  };
  for (const field of fields) {
    visit(field.key);
  }
  return ordered;
};

export const evaluateSafeCalculatedFields = (
  calculatedFields: F06CreateInput['calculatedFields'],
  fieldValues: F06CreateInput['fieldValues'],
): {
  evaluatedFields: F06EvaluatedField[];
  predicatePushdownCount: number;
} => {
  let predicatePushdownCount = 0;
  const computedNumbers = new Map<string, number>();

  for (const [k, v] of Object.entries(fieldValues)) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      computedNumbers.set(k, v);
    }
  }

  const evaluatedFields: F06EvaluatedField[] = [];

  const values = { ...fieldValues };
  for (const field of orderCalculations(calculatedFields, fieldValues)) {
    predicatePushdownCount += field.visibilityConditions.length;
    const visible = field.visibilityConditions.every(
      (cond) => Object.hasOwn(values, cond.fieldKey) && evaluateCondition(cond, values),
    );

    if (!visible) {
      evaluatedFields.push({
        key: field.key,
        visible: false,
        value: null,
        operation: field.operation,
      });
      continue;
    }

    const nums = field.operands.map((op) => {
      const number = computedNumbers.get(op);
      if (number === undefined) {
        throw new RangeError('A visible formula needs visible numeric operands');
      }
      return number;
    });
    let result = 0;

    if (field.operation === 'SUM') {
      result = nums.reduce((acc, n) => acc + n, 0);
    } else if (field.operation === 'SUBTRACT') {
      result = nums.slice(1).reduce((acc, n) => acc - n, nums[0] ?? 0);
    } else if (field.operation === 'MULTIPLY') {
      result = nums.reduce((acc, n) => acc * n, 1);
    } else if (field.operation === 'MIN') {
      result = Math.min(...nums);
    } else if (field.operation === 'MAX') {
      result = Math.max(...nums);
    } else if (field.operation === 'PERCENTAGE') {
      const base = nums[0] ?? 0;
      const pct = nums[1] ?? 0;
      result = (base * pct) / 100;
    }

    if (!Number.isFinite(result)) {
      throw new RangeError('Non-finite result');
    }
    const rounded = Number(result.toFixed(4));
    values[field.key] = rounded;
    computedNumbers.set(field.key, rounded);

    evaluatedFields.push({
      key: field.key,
      visible: true,
      value: rounded,
      operation: field.operation,
    });
  }

  const byKey = new Map(evaluatedFields.map((field) => [field.key, field]));
  return {
    evaluatedFields: calculatedFields.flatMap((field) => byKey.get(field.key) ?? []),
    predicatePushdownCount,
  };
};

export const computeReciprocalRankFusion = (
  signals: F06CreateInput['rankingSignals'],
  k = 60,
): Array<{ fieldKey: string; rrfScore: number }> => {
  return signals
    .map((signal) => ({
      fieldKey: signal.fieldKey,
      rrfScore: Number((1 / (k + signal.lexicalRank) + 1 / (k + signal.semanticRank)).toFixed(6)),
    }))
    .sort((a, b) => b.rrfScore - a.rrfScore || a.fieldKey.localeCompare(b.fieldKey));
};

export type DraftWriter = (
  change: Parameters<FeatureStateRepository['updateWithOptimisticLock']>[0],
  actorId: string,
) => Promise<
  Awaited<ReturnType<FeatureStateRepository['updateWithOptimisticLock']>> | { ok: false; reason: 'INELIGIBLE_DRAFT' }
>;
export const createF06DynamicFieldsService = (deps: {
  apply?: DraftWriter;
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createPlan = async (
    principal: ProdPrincipal,
    rawInput: F06CreateInput,
    idempotencyKey: string,
  ): Promise<
    F06ServiceResult<{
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
        message: 'Dynamic fields query planner is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for dynamic conditional fields',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    let evaluation: ReturnType<typeof evaluateSafeCalculatedFields>;
    try {
      evaluation = evaluateSafeCalculatedFields(rawInput.calculatedFields, rawInput.fieldValues);
    } catch (error) {
      if (!(error instanceof RangeError)) {
        throw error;
      }
      return {
        ok: false,
        status: 400,
        code: 'INVALID_FORMULA',
        message: error.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }
    const { evaluatedFields, predicatePushdownCount } = evaluation;
    const reciprocalRankScores = computeReciprocalRankFusion(rawInput.rankingSignals);
    const requestHash = computePayloadHash(rawInput);
    const planChecksumHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.templateId}:${rawInput.documentId}:${requestHash}`,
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
      type: F06_EVENT_TYPE,
      source: '/api/v2/documenso/dynamic-fields',
      subject: rawInput.documentId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        evaluatedCount: evaluatedFields.length,
        predicatePushdownCount,
        planChecksumHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F06PayloadState = {
      templateId: rawInput.templateId,
      documentId: rawInput.documentId,
      fieldValues: rawInput.fieldValues,
      calculatedFields: rawInput.calculatedFields,
      evaluatedFields,
      reciprocalRankScores,
      predicatePushdownCount,
      planChecksumHex,
      memoryBudgetMb: rawInput.memoryBudgetMb,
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
        unitsConsumed: rawInput.calculatedFields.length,
      });

      resilience.recordTenantSuccess(principal.tenantId);

      if (persisted.outcome === 'CONFLICT') {
        return {
          ok: false,
          status: 409,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'Idempotency-Key was already used with a different dynamic fields payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F06PayloadState>;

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

  const getPlan = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F06ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Dynamic fields plan not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F06PayloadState>;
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

  const listPlans = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F06ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updatePlan = async (
    principal: ProdPrincipal,
    id: string,
    input: F06UpdateInput,
  ): Promise<
    F06ServiceResult<{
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
        message: 'Dynamic fields plan not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F06PayloadState;
    if (
      prevPayload.appliedToDraft ||
      (input.applyToDraft &&
        (!deps.apply ||
          existing.status !== 'EVALUATED' ||
          input.status !== 'LOCKED' ||
          input.fieldValues !== undefined))
    ) {
      return {
        ok: false,
        status: 409,
        code: 'INVALID_APPLY',
        message: 'Apply an evaluated plan without changing its values. Applied plans are immutable.',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }
    const nextFieldValues = input.fieldValues
      ? { ...prevPayload.fieldValues, ...input.fieldValues }
      : prevPayload.fieldValues;
    let evaluation: ReturnType<typeof evaluateSafeCalculatedFields>;
    try {
      evaluation = evaluateSafeCalculatedFields(prevPayload.calculatedFields, nextFieldValues);
    } catch (error) {
      if (!(error instanceof RangeError)) {
        throw error;
      }
      return {
        ok: false,
        status: 400,
        code: 'INVALID_FORMULA',
        message: error.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }
    const { evaluatedFields, predicatePushdownCount } = evaluation;

    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F06_EVENT_TYPE,
      source: '/api/v2/documenso/dynamic-fields',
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

    const nextPayload: F06PayloadState = {
      ...prevPayload,
      ...(input.applyToDraft ? { appliedToDraft: true } : {}),
      fieldValues: nextFieldValues,
      evaluatedFields,
      predicatePushdownCount,
      note: input.note ?? prevPayload.note,
      auditChain: nextChain,
      latestEvent: event,
    };

    const change = {
      tenantId: principal.tenantId,
      id,
      expectedVersion: input.expectedVersion,
      status: input.status,
      payloadJson: nextPayload as unknown as Record<string, unknown>,
      auditChecksum: nextAuditChecksum,
    };
    const updated =
      input.applyToDraft && deps.apply
        ? await deps.apply(change, principal.actorId)
        : await deps.repository.updateWithOptimisticLock(change);
    if (!updated.ok && updated.reason === 'INELIGIBLE_DRAFT') {
      return {
        ok: false,
        status: 409,
        code: updated.reason,
        message:
          'Match each visible output to one empty read-only number field in the owned draft. Check field limits and remove hidden targets.',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }
    if (!updated.ok) {
      return {
        ok: false,
        status: updated.reason === 'NOT_FOUND' ? 404 : 409,
        code: updated.reason,
        message:
          updated.reason === 'VERSION_CONFLICT'
            ? 'Optimistic lock version mismatch; refresh the plan and retry'
            : 'Dynamic fields plan not found',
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

  const deletePlan = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F06ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Dynamic fields plan not found or already deleted',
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

  const formatSseForPlan = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F06ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getPlan(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F06PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F06_EVENT_TYPE,
        source: '/api/v2/documenso/dynamic-fields',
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
    createPlan,
    getPlan,
    listPlans,
    updatePlan,
    deletePlan,
    formatSseForPlan,
  };
};
