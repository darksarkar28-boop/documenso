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

export const F80_FEATURE_CODE = 'R33-F80';
export const F80_EVENT_TYPE = 'com.signet.r33.autonomous_natural_language_ai_execution.v1';

export const F80_PRIVILEGED_RISK_TIERS = ['HIGH', 'CRITICAL'] as const;

export const f80CreateSchema = z.object({
  instructionPrompt: z.string().min(4).max(1024),
  plannedAction: z.enum([
    'PREPARE_DRAFT',
    'ROUTE_FOR_REVIEW',
    'SEND_FOR_SIGNATURE',
    'BULK_REMIND_RECIPIENTS',
    'VOID_ENVELOPE',
  ]),
  riskTier: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']),
  dryRun: z.boolean().default(true),
  humanConfirmationTokenHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  targetEnvelopeIds: z.array(z.string().min(2).max(128)).min(1).max(100),
});

export const f80UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['PLAN_READY', 'AWAITING_HUMAN_CONFIRM', 'EXECUTED', 'ABORTED', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F80CreateInput = z.infer<typeof f80CreateSchema>;
export type F80UpdateInput = z.infer<typeof f80UpdateSchema>;

export type F80PayloadState = {
  instructionPrompt: string;
  plannedAction: string;
  riskTier: string;
  dryRun: boolean;
  targetEnvelopeIds: string[];
  executionPlanDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F80ServiceResult<TData> =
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

export const validateAutonomousNlExecutionPolicy = (input: {
  riskTier: string;
  dryRun: boolean;
  humanConfirmationTokenHash?: string;
}): { ok: true } | { ok: false; status: 403; code: string; message: string } => {
  const isPrivileged = (F80_PRIVILEGED_RISK_TIERS as readonly string[]).includes(input.riskTier);
  if (isPrivileged && !input.dryRun && !input.humanConfirmationTokenHash) {
    return {
      ok: false,
      status: 403,
      code: 'HUMAN_CONFIRMATION_REQUIRED',
      message: `Risk tier ${input.riskTier} requires humanConfirmationTokenHash before non-dry-run autonomous execution`,
    };
  }

  return { ok: true };
};

export const createF80AutonomousNlAiService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createExecutionPlan = async (
    principal: ProdPrincipal,
    rawInput: F80CreateInput,
    idempotencyKey: string,
  ): Promise<
    F80ServiceResult<{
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
        message: 'Autonomous natural-language AI execution service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for autonomous natural-language AI execution',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const policy = validateAutonomousNlExecutionPolicy({
      riskTier: rawInput.riskTier,
      dryRun: rawInput.dryRun,
      humanConfirmationTokenHash: rawInput.humanConfirmationTokenHash,
    });
    if (!policy.ok) {
      return {
        ok: false,
        status: policy.status,
        code: policy.code,
        message: policy.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const requestHash = computePayloadHash(rawInput);
    const executionPlanDigestHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.plannedAction}:${rawInput.riskTier}:${rawInput.targetEnvelopeIds.join(',')}`,
      deps.getSigningSecret(),
    );

    const initialStatus = rawInput.dryRun ? 'PLAN_READY' : 'EXECUTED';
    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: initialStatus,
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F80_EVENT_TYPE,
      source: '/api/v2/documenso/autonomous-nl-ai-execution',
      subject: `${rawInput.plannedAction}:${rawInput.targetEnvelopeIds.length}`,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        plannedAction: rawInput.plannedAction,
        riskTier: rawInput.riskTier,
        dryRun: rawInput.dryRun,
        targetCount: rawInput.targetEnvelopeIds.length,
        executionPlanDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F80PayloadState = {
      instructionPrompt: rawInput.instructionPrompt,
      plannedAction: rawInput.plannedAction,
      riskTier: rawInput.riskTier,
      dryRun: rawInput.dryRun,
      targetEnvelopeIds: rawInput.targetEnvelopeIds,
      executionPlanDigestHex,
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
          message: 'Idempotency-Key was already used with a different autonomous AI execution payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F80PayloadState>;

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

  const getExecutionPlan = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F80ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Autonomous AI execution plan not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F80PayloadState>;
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

  const listExecutionPlans = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F80ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateExecutionPlan = async (
    principal: ProdPrincipal,
    id: string,
    input: F80UpdateInput,
  ): Promise<
    F80ServiceResult<{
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
        message: 'Autonomous AI execution plan not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F80PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F80_EVENT_TYPE,
      source: '/api/v2/documenso/autonomous-nl-ai-execution',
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

    const nextPayload: F80PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the execution plan and retry'
            : 'Autonomous AI execution plan not found',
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

  const deleteExecutionPlan = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F80ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Autonomous AI execution plan not found or already deleted',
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

  const formatSseForExecutionPlan = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F80ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getExecutionPlan(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F80PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F80_EVENT_TYPE,
        source: '/api/v2/documenso/autonomous-nl-ai-execution',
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
    createExecutionPlan,
    getExecutionPlan,
    listExecutionPlans,
    updateExecutionPlan,
    deleteExecutionPlan,
    formatSseForExecutionPlan,
  };
};
