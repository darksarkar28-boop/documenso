import { performance } from 'node:perf_hooks';
import { z } from 'zod';

import type { ProdPrincipal } from '../prod-foundation/prod_auth_guard';
import type { FeatureStateRepository, FeatureStateRow } from './prisma_repositories';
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
  validateBoundedDag,
  verifyAuditChain,
  verifyHmacSha256Hex,
} from './shared_primitives';

export const F05_FEATURE_CODE = 'R33-F05';
export const F05_EVENT_TYPE = 'com.signet.r33.r26_crm_deal_to_signature_auto_sync.v1';

export const f05RuleNodeSchema = z.object({
  id: z.string().min(1).max(64),
  conditionField: z.enum(['dealStage', 'dealAmount', 'currency', 'region', 'accountTier']),
  operator: z.enum(['eq', 'neq', 'gte', 'in']),
  expectedValue: z.union([z.string().max(128), z.number(), z.array(z.string().max(64)).max(16)]),
  action: z.enum(['CREATE_ENVELOPE', 'ATTACH_TEMPLATE', 'NOTIFY_OWNER', 'LOCK_DEAL_STAGE']),
  dependsOn: z.array(z.string().min(1).max(64)).max(16).default([]),
});

export const f05CreateSchema = z.object({
  crmProvider: z.enum(['hubspot', 'salesforce', 'pipedrive', 'r26_native']),
  dealId: z.string().min(1).max(128),
  dealStage: z.string().min(1).max(64),
  dealAmount: z.number().nonnegative(),
  currency: z.string().regex(/^[A-Z]{3}$/, 'currency must be a 3-letter ISO code'),
  region: z.string().min(2).max(32),
  accountTier: z.enum(['smb', 'mid_market', 'enterprise']),
  templateId: z.string().min(1).max(128),
  webhookSignatureHex: z
    .string()
    .regex(/^[a-f0-9]{64}$/i)
    .optional(),
  rules: z.array(f05RuleNodeSchema).min(1).max(32),
});

export const f05UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['EVALUATED', 'SYNCED', 'REJECTED_BOUNDARY', 'COMPLETED', 'FAILED']),
  envelopeId: z.string().min(1).max(128).optional(),
  syncNote: z.string().max(512).optional(),
});

export type F05CreateInput = z.infer<typeof f05CreateSchema>;
export type F05UpdateInput = z.infer<typeof f05UpdateSchema>;

export type F05EvaluatedAction = {
  ruleId: string;
  matched: boolean;
  action: F05CreateInput['rules'][number]['action'];
};

export type F05PayloadState = {
  crmProvider: F05CreateInput['crmProvider'];
  dealId: string;
  dealStage: string;
  dealAmount: number;
  currency: string;
  region: string;
  accountTier: F05CreateInput['accountTier'];
  templateId: string;
  orderedRuleIds: string[];
  dagDepth: number;
  evaluatedActions: F05EvaluatedAction[];
  syncDigestHex: string;
  webhookVerified: boolean;
  envelopeId?: string;
  syncNote?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F05ServiceResult<TData> =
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

const evaluateRuleNode = (
  rule: F05CreateInput['rules'][number],
  context: Pick<F05CreateInput, 'dealStage' | 'dealAmount' | 'currency' | 'region' | 'accountTier'>,
): boolean => {
  const actual = context[rule.conditionField];

  if (rule.operator === 'eq') {
    return actual === rule.expectedValue;
  }

  if (rule.operator === 'neq') {
    return actual !== rule.expectedValue;
  }

  if (rule.operator === 'gte') {
    return typeof actual === 'number' && typeof rule.expectedValue === 'number' && actual >= rule.expectedValue;
  }

  if (rule.operator === 'in') {
    return Array.isArray(rule.expectedValue) && typeof actual === 'string' && rule.expectedValue.includes(actual);
  }

  return false;
};

export const evaluateCrmSyncRuleDag = (
  input: F05CreateInput,
):
  | {
      ok: true;
      orderedRuleIds: string[];
      depth: number;
      evaluatedActions: F05EvaluatedAction[];
    }
  | {
      ok: false;
      code: string;
      message: string;
    } => {
  const dag = validateBoundedDag(
    input.rules.map((rule) => ({
      id: rule.id,
      dependsOn: rule.dependsOn,
    })),
    {
      maxNodes: 32,
      maxDepth: 8,
      maxEdges: 64,
    },
  );

  if (!dag.ok) {
    return dag;
  }

  const ruleMap = new Map(input.rules.map((rule) => [rule.id, rule]));
  const matchedSet = new Set<string>();
  const evaluatedActions: F05EvaluatedAction[] = [];

  for (const ruleId of dag.orderedIds) {
    const rule = ruleMap.get(ruleId);
    if (!rule) {
      continue;
    }

    const depsMatched = rule.dependsOn.every((depId) => matchedSet.has(depId));
    const matched = depsMatched && evaluateRuleNode(rule, input);
    if (matched) {
      matchedSet.add(ruleId);
    }

    evaluatedActions.push({
      ruleId,
      matched,
      action: rule.action,
    });
  }

  return {
    ok: true,
    orderedRuleIds: dag.orderedIds,
    depth: dag.depth,
    evaluatedActions,
  };
};

export const createF05CrmSyncService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createSync = async (
    principal: ProdPrincipal,
    rawInput: F05CreateInput,
    idempotencyKey: string,
  ): Promise<
    F05ServiceResult<{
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
        message: 'Tenant CRM auto-sync circuit breaker is open; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for CRM deal-to-signature sync',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const signingSecret = deps.getSigningSecret();
    const boundaryMessage = `${principal.tenantId}:${rawInput.crmProvider}:${rawInput.dealId}:${rawInput.dealStage}:${rawInput.dealAmount}:${rawInput.currency}`;

    let webhookVerified = false;
    if (rawInput.webhookSignatureHex) {
      webhookVerified = verifyHmacSha256Hex(boundaryMessage, signingSecret, rawInput.webhookSignatureHex);
      if (!webhookVerified) {
        return {
          ok: false,
          status: 403,
          code: 'INVALID_WEBHOOK_SIGNATURE',
          message: 'Fail-closed boundary enforcement rejected invalid CRM webhook HMAC-SHA256 signature',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }
    }

    const evaluated = evaluateCrmSyncRuleDag(rawInput);
    if (!evaluated.ok) {
      return {
        ok: false,
        status: 400,
        code: evaluated.code,
        message: evaluated.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const requestHash = computePayloadHash(rawInput);
    const syncDigestHex = hmacSha256Hex(`${boundaryMessage}:${requestHash}`, signingSecret);

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'EVALUATED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F05_EVENT_TYPE,
      source: '/api/v2/documenso/crm-sync',
      subject: rawInput.dealId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        crmProvider: rawInput.crmProvider,
        dealId: rawInput.dealId,
        matchedActions: evaluated.evaluatedActions.filter((item) => item.matched).map((item) => item.action),
        syncDigestHex,
        webhookVerified,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F05PayloadState = {
      crmProvider: rawInput.crmProvider,
      dealId: rawInput.dealId,
      dealStage: rawInput.dealStage,
      dealAmount: rawInput.dealAmount,
      currency: rawInput.currency,
      region: rawInput.region,
      accountTier: rawInput.accountTier,
      templateId: rawInput.templateId,
      orderedRuleIds: evaluated.orderedRuleIds,
      dagDepth: evaluated.depth,
      evaluatedActions: evaluated.evaluatedActions,
      syncDigestHex,
      webhookVerified,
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
        unitsConsumed: rawInput.rules.length,
      });

      resilience.recordTenantSuccess(principal.tenantId);

      if (persisted.outcome === 'CONFLICT') {
        return {
          ok: false,
          status: 409,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'Idempotency-Key was already used with a different CRM sync payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F05PayloadState>;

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

  const getSync = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F05ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'CRM sync record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F05PayloadState>;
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

  const listSyncs = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F05ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateSync = async (
    principal: ProdPrincipal,
    id: string,
    input: F05UpdateInput,
  ): Promise<
    F05ServiceResult<{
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
        message: 'CRM sync record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F05PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F05_EVENT_TYPE,
      source: '/api/v2/documenso/crm-sync',
      subject: existing.id,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        fromStatus: existing.status,
        toStatus: input.status,
        envelopeId: input.envelopeId ?? prevPayload.envelopeId,
        version: input.expectedVersion + 1,
        auditChecksum: nextAuditChecksum,
      },
    });

    const nextPayload: F05PayloadState = {
      ...prevPayload,
      envelopeId: input.envelopeId ?? prevPayload.envelopeId,
      syncNote: input.syncNote ?? prevPayload.syncNote,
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
            ? 'Optimistic lock version mismatch; refresh the CRM sync record and retry'
            : 'CRM sync record not found',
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

  const deleteSync = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F05ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'CRM sync record not found or already deleted',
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

  const formatSseForSync = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F05ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getSync(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F05PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F05_EVENT_TYPE,
        source: '/api/v2/documenso/crm-sync',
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
    createSync,
    getSync,
    listSyncs,
    updateSync,
    deleteSync,
    formatSseForSync,
  };
};
