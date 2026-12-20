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
  sha256Hex,
  verifyAuditChain,
} from '../prod-batch-1/shared_primitives';
import type { ProdPrincipal } from '../prod-foundation/prod_auth_guard';

export const F25_FEATURE_CODE = 'R33-F25';
export const F25_EVENT_TYPE = 'com.signet.r33.r16_feature_flags_controlled_rollout_sdk.v1';

export const f25CreateSchema = z.object({
  flagKey: z.string().regex(/^[a-z0-9_.-]{2,64}$/),
  subjectId: z.string().min(1).max(128),
  rolloutPct: z.number().min(0).max(100),
  variants: z.array(z.string().min(1)).min(2).max(10).default(['control', 'treatment']),
  forceAllowSubjects: z.array(z.string()).default([]),
  killSwitch: z.boolean().default(false),
});

export const f25UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['ACTIVE', 'PAUSED', 'ROLLED_OUT', 'KILLED']),
  rolloutPct: z.number().min(0).max(100).optional(),
  killSwitch: z.boolean().optional(),
  note: z.string().max(512).optional(),
});

export type F25CreateInput = z.infer<typeof f25CreateSchema>;
export type F25UpdateInput = z.infer<typeof f25UpdateSchema>;

export type F25EvaluationReason = 'KILL_SWITCH' | 'ALLOWLIST' | 'ROLLOUT_BUCKET' | 'OUT_OF_ROLLOUT';

export type F25EvaluationResult = {
  enabled: boolean;
  variant: string;
  bucketBasisPoints: number;
  digestHex: string;
  reason: F25EvaluationReason;
};

export type F25PayloadState = {
  flagKey: string;
  subjectId: string;
  rolloutPct: number;
  variants: string[];
  forceAllowSubjects: string[];
  killSwitch: boolean;
  evaluation: F25EvaluationResult;
  assignmentAttestationHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F25ServiceResult<TData> =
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

export const evaluateStickyFeatureFlag = (input: {
  tenantId: string;
  flagKey: string;
  subjectId: string;
  rolloutPct: number;
  variants: readonly string[];
  forceAllowSubjects: readonly string[];
  killSwitch: boolean;
}): F25EvaluationResult => {
  const digestHex = sha256Hex(`${input.tenantId}:${input.flagKey}:${input.subjectId}`);
  const bucketBasisPoints = Number.parseInt(digestHex.slice(0, 8), 16) % 10000;
  const controlVariant = input.variants[0] ?? 'control';

  if (input.killSwitch) {
    return {
      enabled: false,
      variant: controlVariant,
      bucketBasisPoints,
      digestHex,
      reason: 'KILL_SWITCH',
    };
  }

  const treatmentVariants = input.variants.slice(1);
  const selectedTreatment =
    treatmentVariants.length > 0
      ? (treatmentVariants[bucketBasisPoints % treatmentVariants.length] ?? treatmentVariants[0] ?? controlVariant)
      : controlVariant;

  if (input.forceAllowSubjects.includes(input.subjectId)) {
    return {
      enabled: true,
      variant: selectedTreatment,
      bucketBasisPoints,
      digestHex,
      reason: 'ALLOWLIST',
    };
  }

  if (bucketBasisPoints < input.rolloutPct * 100) {
    return {
      enabled: true,
      variant: selectedTreatment,
      bucketBasisPoints,
      digestHex,
      reason: 'ROLLOUT_BUCKET',
    };
  }

  return {
    enabled: false,
    variant: controlVariant,
    bucketBasisPoints,
    digestHex,
    reason: 'OUT_OF_ROLLOUT',
  };
};

export const createF25FeatureFlagsService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createAssignment = async (
    principal: ProdPrincipal,
    rawInput: F25CreateInput,
    idempotencyKey: string,
  ): Promise<
    F25ServiceResult<{
      record: FeatureStateRow;
      replayed: boolean;
      evaluation: F25EvaluationResult;
      event: CloudEventEnvelope<Record<string, unknown>>;
    }>
  > => {
    const startMark = performance.now();

    if (resilience.isTenantDegraded(principal.tenantId)) {
      return {
        ok: false,
        status: 503,
        code: 'TENANT_CIRCUIT_OPEN',
        message: 'Feature flags service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for feature flag operations',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const evaluation = evaluateStickyFeatureFlag({
      tenantId: principal.tenantId,
      flagKey: rawInput.flagKey,
      subjectId: rawInput.subjectId,
      rolloutPct: rawInput.rolloutPct,
      variants: rawInput.variants,
      forceAllowSubjects: rawInput.forceAllowSubjects,
      killSwitch: rawInput.killSwitch,
    });

    const initialStatus = rawInput.killSwitch ? 'KILLED' : rawInput.rolloutPct >= 100 ? 'ROLLED_OUT' : 'ACTIVE';

    const requestHash = computePayloadHash({
      flagKey: rawInput.flagKey,
      subjectId: rawInput.subjectId,
      rolloutPct: rawInput.rolloutPct,
      variants: rawInput.variants,
      forceAllowSubjects: rawInput.forceAllowSubjects,
      killSwitch: rawInput.killSwitch,
    });

    const assignmentAttestationHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.flagKey}:${rawInput.subjectId}:${evaluation.variant}:${evaluation.bucketBasisPoints}:${requestHash}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: initialStatus,
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F25_EVENT_TYPE,
      source: '/api/v2/documenso/feature-flags',
      subject: `${rawInput.flagKey}:${rawInput.subjectId}`,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        flagKey: rawInput.flagKey,
        subjectId: rawInput.subjectId,
        rolloutPct: rawInput.rolloutPct,
        killSwitch: rawInput.killSwitch,
        enabled: evaluation.enabled,
        variant: evaluation.variant,
        bucketBasisPoints: evaluation.bucketBasisPoints,
        reason: evaluation.reason,
        assignmentAttestationHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F25PayloadState = {
      flagKey: rawInput.flagKey,
      subjectId: rawInput.subjectId,
      rolloutPct: rawInput.rolloutPct,
      variants: rawInput.variants,
      forceAllowSubjects: rawInput.forceAllowSubjects,
      killSwitch: rawInput.killSwitch,
      evaluation,
      assignmentAttestationHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: initialStatus,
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
          message: 'Idempotency-Key was already used with a different feature flag payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F25PayloadState>;

      return {
        ok: true,
        status: persisted.outcome === 'CREATED' ? 201 : 200,
        data: {
          record: persisted.record,
          replayed: persisted.outcome === 'REPLAYED',
          evaluation: persistedPayload.evaluation ?? evaluation,
          event: persistedPayload.latestEvent ?? event,
        },
        latencyMs: measureServerLatencyMs(startMark),
      };
    } catch (error) {
      resilience.recordTenantFailure(principal.tenantId);
      throw error;
    }
  };

  const getAssignment = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F25ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Feature flag assignment not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F25PayloadState>;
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

  const listAssignments = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F25ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateAssignment = async (
    principal: ProdPrincipal,
    id: string,
    input: F25UpdateInput,
  ): Promise<
    F25ServiceResult<{
      record: FeatureStateRow;
      evaluation: F25EvaluationResult;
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
        message: 'Feature flag assignment not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F25PayloadState;
    const nextRolloutPct = input.rolloutPct ?? prevPayload.rolloutPct;
    const nextKillSwitch = input.status === 'KILLED' ? true : (input.killSwitch ?? prevPayload.killSwitch);

    const nextEvaluation = evaluateStickyFeatureFlag({
      tenantId: principal.tenantId,
      flagKey: prevPayload.flagKey,
      subjectId: prevPayload.subjectId,
      rolloutPct: nextRolloutPct,
      variants: prevPayload.variants,
      forceAllowSubjects: prevPayload.forceAllowSubjects,
      killSwitch: nextKillSwitch,
    });

    const payloadHash = computePayloadHash(input);
    const nextAttestationHex = hmacSha256Hex(
      `${principal.tenantId}:${prevPayload.flagKey}:${prevPayload.subjectId}:${nextEvaluation.variant}:${nextEvaluation.bucketBasisPoints}:${payloadHash}`,
      deps.getSigningSecret(),
    );

    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash,
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F25_EVENT_TYPE,
      source: '/api/v2/documenso/feature-flags',
      subject: existing.id,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        flagKey: prevPayload.flagKey,
        subjectId: prevPayload.subjectId,
        fromStatus: existing.status,
        toStatus: input.status,
        rolloutPct: nextRolloutPct,
        killSwitch: nextKillSwitch,
        enabled: nextEvaluation.enabled,
        variant: nextEvaluation.variant,
        reason: nextEvaluation.reason,
        assignmentAttestationHex: nextAttestationHex,
        version: input.expectedVersion + 1,
        auditChecksum: nextAuditChecksum,
      },
    });

    const nextPayload: F25PayloadState = {
      ...prevPayload,
      rolloutPct: nextRolloutPct,
      killSwitch: nextKillSwitch,
      evaluation: nextEvaluation,
      assignmentAttestationHex: nextAttestationHex,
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
            ? 'Optimistic lock version mismatch; refresh the feature flag assignment and retry'
            : 'Feature flag assignment not found',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    return {
      ok: true,
      status: 200,
      data: {
        record: updated.record,
        evaluation: nextEvaluation,
        event,
      },
      latencyMs: measureServerLatencyMs(startMark),
    };
  };

  const deleteAssignment = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F25ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Feature flag assignment not found or already deleted',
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

  const formatSseForAssignment = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F25ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getAssignment(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F25PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F25_EVENT_TYPE,
        source: '/api/v2/documenso/feature-flags',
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
    createAssignment,
    getAssignment,
    listAssignments,
    updateAssignment,
    deleteAssignment,
    formatSseForAssignment,
  };
};
