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

export const F79_FEATURE_CODE = 'R33-F79';
export const F79_EVENT_TYPE = 'com.signet.r33.open_weight_ai_model_research.v1';

export const f79CreateSchema = z.object({
  modelId: z.string().min(2).max(128),
  licenseSpdx: z.enum(['APACHE-2.0', 'MIT', 'BSD-3-CLAUSE', 'LLAMA-3-COMMUNITY', 'NON_COMMERCIAL']),
  weightsSha256Hex: z.string().regex(/^[a-f0-9]{64}$/),
  parameterCountBillions: z.number().positive().max(1000),
  contextWindowTokens: z.number().int().min(2048).max(2000000),
  benchmarkAccuracyScore: z.number().min(0).max(1),
  quantizationFormat: z.enum(['BF16', 'FP8', 'INT8', 'Q4_K_M', 'AWQ']),
});

export const f79UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['EVAL_VERIFIED', 'APPROVED_FOR_SELF_HOST', 'REJECTED', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F79CreateInput = z.infer<typeof f79CreateSchema>;
export type F79UpdateInput = z.infer<typeof f79UpdateSchema>;

export type F79PayloadState = {
  modelId: string;
  licenseSpdx: string;
  weightsSha256Hex: string;
  parameterCountBillions: number;
  contextWindowTokens: number;
  benchmarkAccuracyScore: number;
  quantizationFormat: string;
  evalManifestDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F79ServiceResult<TData> =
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

export const validateOpenWeightModelCandidate = (input: {
  licenseSpdx: string;
  benchmarkAccuracyScore: number;
}): { ok: true } | { ok: false; status: 400 | 403; code: string; message: string } => {
  if (input.licenseSpdx === 'NON_COMMERCIAL') {
    return {
      ok: false,
      status: 403,
      code: 'NON_COMMERCIAL_LICENSE_FORBIDDEN',
      message: 'Open-weight models with NON_COMMERCIAL licenses cannot be approved for commercial Documenso workloads',
    };
  }

  if (input.benchmarkAccuracyScore < 0.7) {
    return {
      ok: false,
      status: 400,
      code: 'BENCHMARK_ACCURACY_BELOW_THRESHOLD',
      message: 'Open-weight model benchmarkAccuracyScore must be at least 0.70 for legal extraction',
    };
  }

  return { ok: true };
};

export const createF79OpenWeightAiService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createModelEval = async (
    principal: ProdPrincipal,
    rawInput: F79CreateInput,
    idempotencyKey: string,
  ): Promise<
    F79ServiceResult<{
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
        message: 'Open-weight AI research service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for open-weight AI research',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const validation = validateOpenWeightModelCandidate({
      licenseSpdx: rawInput.licenseSpdx,
      benchmarkAccuracyScore: rawInput.benchmarkAccuracyScore,
    });
    if (!validation.ok) {
      return {
        ok: false,
        status: validation.status,
        code: validation.code,
        message: validation.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const requestHash = computePayloadHash(rawInput);
    const evalManifestDigestHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.modelId}:${rawInput.weightsSha256Hex}:${rawInput.licenseSpdx}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'EVAL_VERIFIED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F79_EVENT_TYPE,
      source: '/api/v2/documenso/open-weight-ai-research',
      subject: rawInput.modelId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        modelId: rawInput.modelId,
        licenseSpdx: rawInput.licenseSpdx,
        benchmarkAccuracyScore: rawInput.benchmarkAccuracyScore,
        evalManifestDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F79PayloadState = {
      modelId: rawInput.modelId,
      licenseSpdx: rawInput.licenseSpdx,
      weightsSha256Hex: rawInput.weightsSha256Hex,
      parameterCountBillions: rawInput.parameterCountBillions,
      contextWindowTokens: rawInput.contextWindowTokens,
      benchmarkAccuracyScore: rawInput.benchmarkAccuracyScore,
      quantizationFormat: rawInput.quantizationFormat,
      evalManifestDigestHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'EVAL_VERIFIED',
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
          message: 'Idempotency-Key was already used with a different open-weight AI research payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F79PayloadState>;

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

  const getModelEval = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F79ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Open-weight AI evaluation record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F79PayloadState>;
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

  const listModelEvals = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F79ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateModelEval = async (
    principal: ProdPrincipal,
    id: string,
    input: F79UpdateInput,
  ): Promise<
    F79ServiceResult<{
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
        message: 'Open-weight AI evaluation record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F79PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F79_EVENT_TYPE,
      source: '/api/v2/documenso/open-weight-ai-research',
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

    const nextPayload: F79PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the evaluation record and retry'
            : 'Open-weight AI evaluation record not found',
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

  const deleteModelEval = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F79ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Open-weight AI evaluation record not found or already deleted',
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

  const formatSseForModelEval = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F79ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getModelEval(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F79PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F79_EVENT_TYPE,
        source: '/api/v2/documenso/open-weight-ai-research',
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
    createModelEval,
    getModelEval,
    listModelEvals,
    updateModelEval,
    deleteModelEval,
    formatSseForModelEval,
  };
};
