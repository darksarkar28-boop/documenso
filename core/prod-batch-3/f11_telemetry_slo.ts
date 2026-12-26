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
  sha256Hex,
  verifyAuditChain,
} from '../prod-batch-1/shared_primitives';
import type { ProdPrincipal } from '../prod-foundation/prod_auth_guard';

export const F11_FEATURE_CODE = 'R33-F11';
export const F11_EVENT_TYPE = 'com.signet.r33.r07_telemetry_error_usage_metering_hook.v1';

export const f11TraceSchema = z.object({
  traceId: z.string().min(1).max(128),
  statusCode: z.number().int().min(100).max(599),
  latencyMs: z.number().finite().nonnegative(),
  costUsd: z.number().finite().nonnegative(),
  baselineCostUsd: z.number().finite().nonnegative(),
});

export const f11CreateSchema = z.object({
  serviceName: z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/),
  windowMinutes: z.number().int().min(1).max(1440),
  headSampleRate: z.number().min(0).max(1).default(0.1),
  errorBudgetTargetPct: z.number().min(90).max(99.999).default(99.9),
  latencyThresholdMs: z.number().positive().default(500),
  costAnomalyMultiplier: z.number().positive().default(2.0),
  traces: z.array(f11TraceSchema).min(1).max(200),
});

export const f11UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['RECORDED', 'SLO_BREACH', 'MITIGATED', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F11TraceInput = z.infer<typeof f11TraceSchema>;
export type F11CreateInput = z.infer<typeof f11CreateSchema>;
export type F11UpdateInput = z.infer<typeof f11UpdateSchema>;

export type F11SamplingConfig = {
  headSampleRate: number;
  errorBudgetTargetPct: number;
  latencyThresholdMs: number;
  costAnomalyMultiplier: number;
};

export type F11SamplingReason = 'ERROR_TRACE' | 'HIGH_LATENCY' | 'COST_ANOMALY' | 'HEAD_SAMPLED' | 'DROPPED';

export type F11SampledTrace = {
  traceId: string;
  statusCode: number;
  latencyMs: number;
  costUsd: number;
  baselineCostUsd: number;
  kept: boolean;
  reasons: F11SamplingReason[];
};

export type F11SamplingEvaluation = {
  totalTraces: number;
  keptTraces: number;
  droppedTraces: number;
  errorCount: number;
  highLatencyCount: number;
  costAnomalyCount: number;
  headSampledCount: number;
  totalCostUsd: number;
  sloErrorRatePct: number;
  sloAllowedErrorRatePct: number;
  sloBreached: boolean;
  sampledTraces: F11SampledTrace[];
};

export type F11PayloadState = {
  serviceName: string;
  windowMinutes: number;
  headSampleRate: number;
  errorBudgetTargetPct: number;
  latencyThresholdMs: number;
  costAnomalyMultiplier: number;
  evaluation: F11SamplingEvaluation;
  windowAttestationHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F11ServiceResult<TData> =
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

const deterministicHeadSample = (traceId: string, headSampleRate: number): boolean => {
  if (headSampleRate <= 0) {
    return false;
  }

  if (headSampleRate >= 1) {
    return true;
  }

  const hashHex = sha256Hex(traceId);
  const hashInt = Number.parseInt(hashHex.slice(0, 8), 16);
  const normalized = hashInt / 0x100000000;

  return normalized < headSampleRate;
};

export const evaluateAdaptiveSampling = (traces: F11TraceInput[], config: F11SamplingConfig): F11SamplingEvaluation => {
  let keptTraces = 0;
  let droppedTraces = 0;
  let errorCount = 0;
  let highLatencyCount = 0;
  let costAnomalyCount = 0;
  let headSampledCount = 0;
  let totalCostUsd = 0;

  const sampledTraces: F11SampledTrace[] = [];

  for (const trace of traces) {
    totalCostUsd += trace.costUsd;
    const reasons: F11SamplingReason[] = [];

    const isError = trace.statusCode >= 500;
    const isHighLatency = trace.latencyMs >= config.latencyThresholdMs;
    const isCostAnomaly = trace.costUsd > 0 && trace.costUsd >= trace.baselineCostUsd * config.costAnomalyMultiplier;

    if (isError) {
      errorCount += 1;
      reasons.push('ERROR_TRACE');
    }

    if (isHighLatency) {
      highLatencyCount += 1;
      reasons.push('HIGH_LATENCY');
    }

    if (isCostAnomaly) {
      costAnomalyCount += 1;
      reasons.push('COST_ANOMALY');
    }

    let kept = reasons.length > 0;

    if (!kept) {
      if (deterministicHeadSample(trace.traceId, config.headSampleRate)) {
        kept = true;
        headSampledCount += 1;
        reasons.push('HEAD_SAMPLED');
      } else {
        reasons.push('DROPPED');
      }
    }

    if (kept) {
      keptTraces += 1;
    } else {
      droppedTraces += 1;
    }

    if (!kept) {
      continue;
    }
    sampledTraces.push({
      traceId: trace.traceId,
      statusCode: trace.statusCode,
      latencyMs: trace.latencyMs,
      costUsd: trace.costUsd,
      baselineCostUsd: trace.baselineCostUsd,
      kept,
      reasons,
    });
  }

  const totalTraces = traces.length;
  const sloErrorRatePct = totalTraces > 0 ? Number(((errorCount / totalTraces) * 100).toFixed(4)) : 0;
  const sloAllowedErrorRatePct = Number((100 - config.errorBudgetTargetPct).toFixed(4));
  const sloBreached = sloErrorRatePct > sloAllowedErrorRatePct;

  return {
    totalTraces,
    keptTraces,
    droppedTraces,
    errorCount,
    highLatencyCount,
    costAnomalyCount,
    headSampledCount,
    totalCostUsd: Number(totalCostUsd.toFixed(6)),
    sloErrorRatePct,
    sloAllowedErrorRatePct,
    sloBreached,
    sampledTraces,
  };
};

export const createF11TelemetrySloService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createWindow = async (
    principal: ProdPrincipal,
    rawInput: F11CreateInput,
    idempotencyKey: string,
  ): Promise<
    F11ServiceResult<{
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
        message: 'Telemetry SLO metering pipeline is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for telemetry SLO metering',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const safeTraces = rawInput.traces.map((trace) => ({
      ...trace,
      traceId: hmacSha256Hex(canonicalJson(['trace', principal.tenantId, trace.traceId]), deps.getSigningSecret()),
    }));
    const evaluation = evaluateAdaptiveSampling(safeTraces, {
      headSampleRate: rawInput.headSampleRate,
      errorBudgetTargetPct: rawInput.errorBudgetTargetPct,
      latencyThresholdMs: rawInput.latencyThresholdMs,
      costAnomalyMultiplier: rawInput.costAnomalyMultiplier,
    });

    const initialStatus = evaluation.sloBreached ? 'SLO_BREACH' : 'RECORDED';
    const requestHash = computePayloadHash(rawInput);
    const windowAttestationHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.serviceName}:${rawInput.windowMinutes}:${requestHash}`,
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
      type: F11_EVENT_TYPE,
      source: '/api/v2/documenso/telemetry-slo',
      subject: rawInput.serviceName,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        serviceName: rawInput.serviceName,
        windowMinutes: rawInput.windowMinutes,
        totalTraces: evaluation.totalTraces,
        keptTraces: evaluation.keptTraces,
        sloErrorRatePct: evaluation.sloErrorRatePct,
        sloBreached: evaluation.sloBreached,
        windowAttestationHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F11PayloadState = {
      serviceName: rawInput.serviceName,
      windowMinutes: rawInput.windowMinutes,
      headSampleRate: rawInput.headSampleRate,
      errorBudgetTargetPct: rawInput.errorBudgetTargetPct,
      latencyThresholdMs: rawInput.latencyThresholdMs,
      costAnomalyMultiplier: rawInput.costAnomalyMultiplier,
      evaluation,
      windowAttestationHex,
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
        unitsConsumed: rawInput.traces.length,
      });

      resilience.recordTenantSuccess(principal.tenantId);

      if (persisted.outcome === 'CONFLICT') {
        return {
          ok: false,
          status: 409,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'Idempotency-Key was already used with a different telemetry SLO payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F11PayloadState>;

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

  const getWindow = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F11ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Telemetry SLO window not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F11PayloadState>;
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

  const listWindows = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F11ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateWindow = async (
    principal: ProdPrincipal,
    id: string,
    input: F11UpdateInput,
  ): Promise<
    F11ServiceResult<{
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
        message: 'Telemetry SLO window not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F11PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F11_EVENT_TYPE,
      source: '/api/v2/documenso/telemetry-slo',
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

    const nextPayload: F11PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the window and retry'
            : 'Telemetry SLO window not found',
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

  const deleteWindow = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F11ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Telemetry SLO window not found or already deleted',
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

  const formatSseForWindow = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F11ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getWindow(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F11PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F11_EVENT_TYPE,
        source: '/api/v2/documenso/telemetry-slo',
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
    createWindow,
    getWindow,
    listWindows,
    updateWindow,
    deleteWindow,
    formatSseForWindow,
  };
};

export const windowMetrics = (windows: readonly F11PayloadState[]) => {
  const totals = windows.reduce(
    (acc, { evaluation }) => ({
      requests: acc.requests + evaluation.totalTraces,
      errors: acc.errors + evaluation.errorCount,
      breaches: acc.breaches + Number(evaluation.sloBreached),
    }),
    { requests: 0, errors: 0, breaches: 0 },
  );
  return Object.entries(totals)
    .map(([name, value]) => `# TYPE documenso_window_${name} gauge\ndocumenso_window_${name} ${value}\n`)
    .join('');
};
