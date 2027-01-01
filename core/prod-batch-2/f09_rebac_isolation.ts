import { BlockList, isIP } from 'node:net';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';

import type { FeatureStateRepository, FeatureStateRow } from '../prod-batch-1/prisma_repositories';
import {
  type AuditTransition,
  appendAuditTransition,
  type CloudEventEnvelope,
  canonicalJson,
  computePayloadHash,
  createCloudEvent,
  createTenantResilienceController,
  formatCloudEventSse,
  hmacSha256Hex,
  measureServerLatencyMs,
  verifyAuditChain,
} from '../prod-batch-1/shared_primitives';
import type { ProdPrincipal } from '../prod-foundation/prod_auth_guard';

export const F09_FEATURE_CODE = 'R33-F09';
export const F09_EVENT_TYPE = 'com.signet.r33.r22_authzed_rebac_tenant_isolation.v1';

const KNOWN_ENTITY_PREFIXES = new Set<string>([
  'organisation',
  'team',
  'envelope',
  'template',
  'vault',
  'user',
  'service_account',
  'team_member',
]);

const addNetwork = (list: BlockList, entry: string) => {
  const [ip, bits, ...extra] = entry.split('/');
  const version = isIP(ip);
  const maximum = version === 4 ? 32 : 128;
  if (
    !version ||
    ip.includes('%') ||
    extra.length ||
    (bits !== undefined && (!/^(0|[1-9]\d{0,2})$/.test(bits) || Number(bits) > maximum))
  ) {
    return false;
  }
  list.addSubnet(ip, bits === undefined ? maximum : Number(bits), version === 4 ? 'ipv4' : 'ipv6');
  return true;
};

const matchesNetwork = (entries: string[], ip?: string) => {
  if (!ip || !isIP(ip) || ip.includes('%')) {
    return false;
  }
  const list = new BlockList();
  return entries.every((item) => addNetwork(list, item)) && list.check(ip, isIP(ip) === 4 ? 'ipv4' : 'ipv6');
};

export const f09ConditionsSchema = z.object({
  ipAllowlist: z
    .array(
      z
        .string()
        .min(1)
        .max(64)
        .refine((item) => addNetwork(new BlockList(), item)),
    )
    .min(1)
    .max(32)
    .optional(),
  requireMfa: z.boolean().optional(),
});

export const f09TupleSchema = z.object({
  objectType: z.string().min(1).max(64),
  objectId: z.string().min(1).max(128),
  relation: z.string().min(1).max(64),
  subjectId: z.string().min(1).max(128),
});

export const f09CreateSchema = z.object({
  namespace: z.enum(['organisation', 'team', 'envelope', 'template', 'vault']),
  objectId: z.string().min(1).max(128),
  relation: z.enum(['owner', 'admin', 'editor', 'viewer', 'signer']),
  subjectType: z.enum(['user', 'service_account', 'team_member']),
  subjectId: z.string().min(1).max(128),
  effect: z.enum(['ALLOW', 'DENY']),
  outboxEventType: z.string().min(1).max(128).optional(),
  conditions: f09ConditionsSchema.optional(),
  tuples: z.array(f09TupleSchema).max(32).optional(),
});

export const f09UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['ACTIVE', 'REVOKED']),
  effect: z.enum(['ALLOW', 'DENY']).optional(),
  reason: z.string().max(512).optional(),
});

export type F09ConditionsInput = z.infer<typeof f09ConditionsSchema>;
export type F09TupleInput = z.infer<typeof f09TupleSchema>;
export type F09CreateInput = z.infer<typeof f09CreateSchema>;
export type F09UpdateInput = z.infer<typeof f09UpdateSchema>;

export type F09RebacDecisionInput = {
  tenantId: string;
  namespace: F09CreateInput['namespace'];
  objectId: string;
  relation: F09CreateInput['relation'];
  subjectType: F09CreateInput['subjectType'];
  subjectId: string;
  effect: F09CreateInput['effect'];
  conditions?: F09ConditionsInput;
  tuples?: readonly F09TupleInput[];
  mfaVerified?: boolean;
  trustedClientIp?: string;
};

export type F09RebacDecisionResult = {
  allowed: boolean;
  effect: 'ALLOW' | 'DENY';
  reasonCode:
    | 'PROVIDER_CHECK_REQUIRED'
    | 'ALLOWED'
    | 'EXPLICIT_DENY'
    | 'CROSS_TENANT_DENIED'
    | 'MFA_REQUIRED'
    | 'IP_DENIED'
    | 'FAIL_CLOSED_DEFAULT_DENY';
  tenantPrefix: string;
  evaluatedTupleCount: number;
  mfaRequired: boolean;
  isolated: boolean;
};

export type F09PayloadState = {
  namespace: F09CreateInput['namespace'];
  objectId: string;
  relation: F09CreateInput['relation'];
  subjectType: F09CreateInput['subjectType'];
  subjectId: string;
  effect: F09CreateInput['effect'];
  outboxEventType?: string;
  conditions?: F09ConditionsInput;
  tuples: F09TupleInput[];
  reason?: string;
  decision: F09RebacDecisionResult;
  tupleProofDigest: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F09ServiceResult<TData> =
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

const isCrossTenantIdentifier = (identifier: string, tenantId: string): boolean => {
  const trimmed = identifier.trim();
  if (
    trimmed !== identifier ||
    /[\\%\p{Cc}\p{Cf}]/u.test(identifier) ||
    trimmed.split(/[:/]/).some((segment) => !segment || segment === '.' || segment === '..')
  ) {
    return true;
  }

  if (trimmed.startsWith(`${tenantId}:`) || trimmed.startsWith(`${tenantId}/`)) {
    return false;
  }

  const delimiterIndex = Math.min(
    trimmed.includes(':') ? trimmed.indexOf(':') : Number.POSITIVE_INFINITY,
    trimmed.includes('/') ? trimmed.indexOf('/') : Number.POSITIVE_INFINITY,
  );

  if (!Number.isFinite(delimiterIndex)) {
    return false;
  }

  const firstSegment = trimmed.slice(0, delimiterIndex);
  if (firstSegment === tenantId) {
    return false;
  }

  if (KNOWN_ENTITY_PREFIXES.has(firstSegment)) {
    const rest = trimmed.slice(delimiterIndex + 1);
    const secondDelimiter = Math.min(
      rest.includes(':') ? rest.indexOf(':') : Number.POSITIVE_INFINITY,
      rest.includes('/') ? rest.indexOf('/') : Number.POSITIVE_INFINITY,
    );
    if (!Number.isFinite(secondDelimiter)) {
      return false;
    }
    const secondSegment = rest.slice(0, secondDelimiter);
    return secondSegment !== tenantId;
  }

  return true;
};

export const evaluateRebacTupleDecision = (input: F09RebacDecisionInput): F09RebacDecisionResult => {
  const tenantId = input.tenantId.trim();
  const tenantPrefix = `${tenantId}:`;
  const tuples = input.tuples ?? [];
  const evaluatedTupleCount = 1 + tuples.length;
  const mfaRequired = input.conditions?.requireMfa === true;

  if (tenantId.length === 0 || input.objectId.trim().length === 0 || input.subjectId.trim().length === 0) {
    return {
      allowed: false,
      effect: 'DENY',
      reasonCode: 'FAIL_CLOSED_DEFAULT_DENY',
      tenantPrefix,
      evaluatedTupleCount,
      mfaRequired,
      isolated: false,
    };
  }

  if (isCrossTenantIdentifier(input.objectId, tenantId) || isCrossTenantIdentifier(input.subjectId, tenantId)) {
    return {
      allowed: false,
      effect: 'DENY',
      reasonCode: 'CROSS_TENANT_DENIED',
      tenantPrefix,
      evaluatedTupleCount,
      mfaRequired,
      isolated: false,
    };
  }

  for (const tuple of tuples) {
    if (isCrossTenantIdentifier(tuple.objectId, tenantId) || isCrossTenantIdentifier(tuple.subjectId, tenantId)) {
      return {
        allowed: false,
        effect: 'DENY',
        reasonCode: 'CROSS_TENANT_DENIED',
        tenantPrefix,
        evaluatedTupleCount,
        mfaRequired,
        isolated: false,
      };
    }
  }

  if (input.effect === 'DENY') {
    return {
      allowed: false,
      effect: 'DENY',
      reasonCode: 'EXPLICIT_DENY',
      tenantPrefix,
      evaluatedTupleCount,
      mfaRequired,
      isolated: true,
    };
  }

  if (input.conditions?.ipAllowlist && !matchesNetwork(input.conditions.ipAllowlist, input.trustedClientIp)) {
    return {
      allowed: false,
      effect: 'DENY',
      reasonCode: 'IP_DENIED',
      tenantPrefix,
      evaluatedTupleCount,
      mfaRequired,
      isolated: true,
    };
  }

  if (mfaRequired && input.mfaVerified !== true) {
    return {
      allowed: false,
      effect: 'DENY',
      reasonCode: 'MFA_REQUIRED',
      tenantPrefix,
      evaluatedTupleCount,
      mfaRequired: true,
      isolated: true,
    };
  }

  if (input.effect === 'ALLOW') {
    return {
      allowed: true,
      effect: 'ALLOW',
      reasonCode: 'ALLOWED',
      tenantPrefix,
      evaluatedTupleCount,
      mfaRequired,
      isolated: true,
    };
  }

  return {
    allowed: false,
    effect: 'DENY',
    reasonCode: 'FAIL_CLOSED_DEFAULT_DENY',
    tenantPrefix,
    evaluatedTupleCount,
    mfaRequired,
    isolated: false,
  };
};

export const computeTupleProofDigest = (
  params: {
    tenantId: string;
    namespace: string;
    objectId: string;
    relation: string;
    subjectType: string;
    subjectId: string;
    effect: string;
    conditions?: F09ConditionsInput;
    tuples: readonly F09TupleInput[];
  },
  signingSecret: string,
): string => {
  return hmacSha256Hex(canonicalJson(params), signingSecret);
};

// A stored preview cannot authorize an application operation.
const preview = (input: F09RebacDecisionInput): F09RebacDecisionResult => {
  const result = evaluateRebacTupleDecision(input);
  return result.allowed ? { ...result, allowed: false, effect: 'DENY', reasonCode: 'PROVIDER_CHECK_REQUIRED' } : result;
};

export const createF09RebacIsolationService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createPolicy = async (
    principal: ProdPrincipal,
    rawInput: F09CreateInput,
    idempotencyKey: string,
  ): Promise<
    F09ServiceResult<{
      record: FeatureStateRow;
      replayed: boolean;
      decision: F09RebacDecisionResult;
      event: CloudEventEnvelope<Record<string, unknown>>;
    }>
  > => {
    const startMark = performance.now();

    if (resilience.isTenantDegraded(principal.tenantId)) {
      return {
        ok: false,
        status: 503,
        code: 'TENANT_CIRCUIT_OPEN',
        message: 'Tenant Authzed ReBAC pipeline is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for ReBAC policy creation',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const tuples = rawInput.tuples ?? [];
    const decision = preview({
      tenantId: principal.tenantId,
      namespace: rawInput.namespace,
      objectId: rawInput.objectId,
      relation: rawInput.relation,
      subjectType: rawInput.subjectType,
      subjectId: rawInput.subjectId,
      effect: rawInput.effect,
      conditions: rawInput.conditions,
      tuples,
    });

    if (decision.reasonCode === 'CROSS_TENANT_DENIED') {
      return {
        ok: false,
        status: 400,
        code: 'CROSS_TENANT_DENIED',
        message: 'Cross-tenant subject or object reference is prohibited by strict tenant isolation',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const requestHash = computePayloadHash(rawInput);
    const signingSecret = deps.getSigningSecret();
    const tupleProofDigest = computeTupleProofDigest(
      {
        tenantId: principal.tenantId,
        namespace: rawInput.namespace,
        objectId: rawInput.objectId,
        relation: rawInput.relation,
        subjectType: rawInput.subjectType,
        subjectId: rawInput.subjectId,
        effect: rawInput.effect,
        conditions: rawInput.conditions,
        tuples,
      },
      signingSecret,
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'ACTIVE',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });

    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';
    const event = createCloudEvent({
      type: F09_EVENT_TYPE,
      source: '/api/v2/documenso/rebac-isolation',
      subject: `${rawInput.namespace}:${rawInput.objectId}`,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        namespace: rawInput.namespace,
        objectId: rawInput.objectId,
        relation: rawInput.relation,
        subjectType: rawInput.subjectType,
        subjectId: rawInput.subjectId,
        effect: rawInput.effect,
        decision,
        tupleProofDigest,
        outboxEventType: rawInput.outboxEventType,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F09PayloadState = {
      namespace: rawInput.namespace,
      objectId: rawInput.objectId,
      relation: rawInput.relation,
      subjectType: rawInput.subjectType,
      subjectId: rawInput.subjectId,
      effect: rawInput.effect,
      outboxEventType: rawInput.outboxEventType,
      conditions: rawInput.conditions,
      tuples,
      decision,
      tupleProofDigest,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'ACTIVE',
        payloadJson: payloadState as unknown as Record<string, unknown>,
        auditChecksum: latestAuditChecksum,
        unitsConsumed: decision.evaluatedTupleCount,
      });

      resilience.recordTenantSuccess(principal.tenantId);

      if (persisted.outcome === 'CONFLICT') {
        return {
          ok: false,
          status: 409,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'Idempotency-Key was already used with a different request payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F09PayloadState>;

      return {
        ok: true,
        status: persisted.outcome === 'CREATED' ? 201 : 200,
        data: {
          record: persisted.record,
          replayed: persisted.outcome === 'REPLAYED',
          decision: persistedPayload.decision ?? decision,
          event: persistedPayload.latestEvent ?? event,
        },
        latencyMs: measureServerLatencyMs(startMark),
      };
    } catch (error) {
      resilience.recordTenantFailure(principal.tenantId);
      throw error;
    }
  };

  const getPolicy = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F09ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'ReBAC isolation policy not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F09PayloadState>;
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

  const listPolicies = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F09ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updatePolicy = async (
    principal: ProdPrincipal,
    id: string,
    input: F09UpdateInput,
  ): Promise<
    F09ServiceResult<{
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
        message: 'ReBAC isolation policy not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F09PayloadState;
    const nextEffect = input.effect ?? prevPayload.effect;
    const tuples = Array.isArray(prevPayload.tuples) ? prevPayload.tuples : [];

    const nextDecision = preview({
      tenantId: principal.tenantId,
      namespace: prevPayload.namespace,
      objectId: prevPayload.objectId,
      relation: prevPayload.relation,
      subjectType: prevPayload.subjectType,
      subjectId: prevPayload.subjectId,
      effect: nextEffect,
      conditions: prevPayload.conditions,
      tuples,
    });

    const nextTupleProofDigest = computeTupleProofDigest(
      {
        tenantId: principal.tenantId,
        namespace: prevPayload.namespace,
        objectId: prevPayload.objectId,
        relation: prevPayload.relation,
        subjectType: prevPayload.subjectType,
        subjectId: prevPayload.subjectId,
        effect: nextEffect,
        conditions: prevPayload.conditions,
        tuples,
      },
      deps.getSigningSecret(),
    );

    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const updateHash = computePayloadHash(input);
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: updateHash,
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F09_EVENT_TYPE,
      source: '/api/v2/documenso/rebac-isolation',
      subject: existing.id,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        fromStatus: existing.status,
        toStatus: input.status,
        effect: nextEffect,
        reason: input.reason,
        decision: nextDecision,
        tupleProofDigest: nextTupleProofDigest,
        version: input.expectedVersion + 1,
        auditChecksum: nextAuditChecksum,
      },
    });

    const nextPayload: F09PayloadState = {
      ...prevPayload,
      effect: nextEffect,
      reason: input.reason ?? prevPayload.reason,
      decision: nextDecision,
      tupleProofDigest: nextTupleProofDigest,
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
            ? 'Optimistic lock version mismatch; refresh the policy and retry'
            : 'ReBAC isolation policy not found',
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

  const deletePolicy = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F09ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'ReBAC isolation policy not found or already deleted',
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

  const formatSseForPolicy = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F09ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getPolicy(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F09PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F09_EVENT_TYPE,
        source: '/api/v2/documenso/rebac-isolation',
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
    createPolicy,
    getPolicy,
    listPolicies,
    updatePolicy,
    deletePolicy,
    formatSseForPolicy,
  };
};
