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
import type { BenchmarkCache } from './f21_cache';

export const F21_FEATURE_CODE = 'R33-F21';
export const F21_EVENT_TYPE = 'com.signet.r33.edge_caching_streaming_latency_optimization.v1';

export const f21CreateSchema = z
  .object({
    routePattern: z.string().min(1).max(160),
    cacheTier: z.enum(['EDGE_CDN', 'REDIS_LRU', 'HYBRID_SINGLEFLIGHT']),
    ttlSeconds: z.number().int().min(5).max(86400).default(60),
    baselineP95Ms: z.number().positive(),
    observedP95Ms: z.number().min(0),
    coalescedRequests: z.number().int().min(0).default(0),
    totalRequests: z.number().int().positive().default(1),
    cacheHits: z.number().int().min(0).default(0),
  })
  .refine(
    (item) => item.cacheHits <= item.totalRequests && item.coalescedRequests < item.totalRequests,
    'Inconsistent request counters',
  );

export const f21UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['SLA_MISSED', 'WARMING', 'PURGED']),
  note: z.string().max(512).optional(),
});

export type F21CreateInput = z.infer<typeof f21CreateSchema>;
export type F21UpdateInput = z.infer<typeof f21UpdateSchema>;

export type F21SlaEvaluation = {
  latencyReductionPct: number;
  cacheHitRatePct: number;
  singleflightSavingsPct: number;
  slaMet: boolean;
};

export type F21PayloadState = {
  routePattern: string;
  cacheTier: F21CreateInput['cacheTier'];
  ttlSeconds: number;
  baselineP95Ms: number;
  observedP95Ms: number;
  coalescedRequests: number;
  totalRequests: number;
  cacheHits: number;
  latencyReductionPct: number;
  cacheHitRatePct: number;
  singleflightSavingsPct: number;
  slaMet: boolean;
  submissionReceiptHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F21ServiceResult<TData> =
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

export const evaluateEdgeLatencySla = (input: {
  baselineP95Ms: number;
  observedP95Ms: number;
  coalescedRequests: number;
  totalRequests: number;
  cacheHits: number;
}): F21SlaEvaluation => {
  const latencyReductionPct = Number(
    (((input.baselineP95Ms - input.observedP95Ms) / input.baselineP95Ms) * 100).toFixed(2),
  );
  const safeTotal = Math.max(1, input.totalRequests);
  const cacheHitRatePct = Number(((Math.min(input.cacheHits, safeTotal) / safeTotal) * 100).toFixed(2));
  const singleflightSavingsPct = Number(((Math.min(input.coalescedRequests, safeTotal) / safeTotal) * 100).toFixed(2));
  // Apply the target before rounding for display. A 39.999% reduction fails.
  const slaMet = input.observedP95Ms <= input.baselineP95Ms * 0.6;

  return {
    latencyReductionPct,
    cacheHitRatePct,
    singleflightSavingsPct,
    slaMet,
  };
};

export const createF21EdgeCachingService = (deps: {
  repository: FeatureStateRepository;
  cache?: BenchmarkCache;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createBenchmarkRun = async (
    principal: ProdPrincipal,
    rawInput: F21CreateInput,
    idempotencyKey: string,
  ): Promise<
    F21ServiceResult<{
      record: FeatureStateRow;
      replayed: boolean;
      sla: F21SlaEvaluation;
      event: CloudEventEnvelope<Record<string, unknown>>;
    }>
  > => {
    const startMark = performance.now();

    if (resilience.isTenantDegraded(principal.tenantId)) {
      return {
        ok: false,
        status: 503,
        code: 'TENANT_CIRCUIT_OPEN',
        message: 'Edge caching benchmark service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for edge caching benchmark operations',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const sla = evaluateEdgeLatencySla({
      baselineP95Ms: rawInput.baselineP95Ms,
      observedP95Ms: rawInput.observedP95Ms,
      coalescedRequests: rawInput.coalescedRequests,
      totalRequests: rawInput.totalRequests,
      cacheHits: rawInput.cacheHits,
    });

    const initialStatus = sla.slaMet ? 'UNVERIFIED' : 'SLA_MISSED';

    const requestHash = computePayloadHash({
      routePattern: rawInput.routePattern,
      cacheTier: rawInput.cacheTier,
      ttlSeconds: rawInput.ttlSeconds,
      baselineP95Ms: rawInput.baselineP95Ms,
      observedP95Ms: rawInput.observedP95Ms,
      coalescedRequests: rawInput.coalescedRequests,
      totalRequests: rawInput.totalRequests,
      cacheHits: rawInput.cacheHits,
    });

    const submissionReceiptHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.routePattern}:${rawInput.cacheTier}:${sla.latencyReductionPct}:${requestHash}`,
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
      type: F21_EVENT_TYPE,
      source: '/api/v2/documenso/edge-caching',
      subject: rawInput.routePattern,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        routePattern: rawInput.routePattern,
        cacheTier: rawInput.cacheTier,
        ttlSeconds: rawInput.ttlSeconds,
        latencyReductionPct: sla.latencyReductionPct,
        cacheHitRatePct: sla.cacheHitRatePct,
        singleflightSavingsPct: sla.singleflightSavingsPct,
        slaMet: sla.slaMet,
        submissionReceiptHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F21PayloadState = {
      routePattern: rawInput.routePattern,
      cacheTier: rawInput.cacheTier,
      ttlSeconds: rawInput.ttlSeconds,
      baselineP95Ms: rawInput.baselineP95Ms,
      observedP95Ms: rawInput.observedP95Ms,
      coalescedRequests: rawInput.coalescedRequests,
      totalRequests: rawInput.totalRequests,
      cacheHits: rawInput.cacheHits,
      latencyReductionPct: sla.latencyReductionPct,
      cacheHitRatePct: sla.cacheHitRatePct,
      singleflightSavingsPct: sla.singleflightSavingsPct,
      slaMet: sla.slaMet,
      submissionReceiptHex,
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
          message: 'Idempotency-Key was already used with a different edge caching benchmark payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F21PayloadState>;
      const persistedSla: F21SlaEvaluation = {
        latencyReductionPct: persistedPayload.latencyReductionPct ?? sla.latencyReductionPct,
        cacheHitRatePct: persistedPayload.cacheHitRatePct ?? sla.cacheHitRatePct,
        singleflightSavingsPct: persistedPayload.singleflightSavingsPct ?? sla.singleflightSavingsPct,
        slaMet: persistedPayload.slaMet ?? sla.slaMet,
      };

      return {
        ok: true,
        status: persisted.outcome === 'CREATED' ? 201 : 200,
        data: {
          record: persisted.record,
          replayed: persisted.outcome === 'REPLAYED',
          sla: persistedSla,
          event: persistedPayload.latestEvent ?? event,
        },
        latencyMs: measureServerLatencyMs(startMark),
      };
    } catch (error) {
      resilience.recordTenantFailure(principal.tenantId);
      throw error;
    }
  };

  const read = singleflight<FeatureStateRow | null>();

  const getBenchmarkRun = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F21ServiceResult<{ record: FeatureStateRow; auditValid: boolean; verifiedJson?: string }>> => {
    const startMark = performance.now();
    const load = () => deps.repository.findByIdForTenant(principal.tenantId, id);
    let record: FeatureStateRow | null;
    try {
      record = await read(JSON.stringify([principal.tenantId, id]), () =>
        deps.cache ? deps.cache.read(principal.tenantId, id, load) : load(),
      );
    } catch (error) {
      if (!(error instanceof FlightLimit)) {
        throw error;
      }
      return {
        ok: false,
        status: 503,
        code: 'READ_CAPACITY',
        message: 'Concurrent read limit reached. Retry shortly.',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Edge caching benchmark run not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const verifiedJson = deps.cache?.verifiedJson(record);
    const auditValid =
      verifiedJson !== undefined ||
      verifyAuditChain((record.payload_json as Partial<F21PayloadState>).auditChain ?? []).valid;

    return {
      ok: true,
      status: 200,
      data: {
        record,
        auditValid,
        verifiedJson,
      },
      latencyMs: measureServerLatencyMs(startMark),
    };
  };

  const listBenchmarkRuns = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F21ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateBenchmarkRun = async (
    principal: ProdPrincipal,
    id: string,
    input: F21UpdateInput,
  ): Promise<
    F21ServiceResult<{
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
        message: 'Edge caching benchmark run not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F21PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F21_EVENT_TYPE,
      source: '/api/v2/documenso/edge-caching',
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

    const nextPayload: F21PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the benchmark run and retry'
            : 'Edge caching benchmark run not found',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    read.invalidate(JSON.stringify([principal.tenantId, id]));
    await deps.cache?.invalidate(principal.tenantId, id);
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

  const deleteBenchmarkRun = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F21ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Edge caching benchmark run not found or already deleted',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    read.invalidate(JSON.stringify([principal.tenantId, id]));
    await deps.cache?.invalidate(principal.tenantId, id);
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

  const formatSseForBenchmarkRun = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F21ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getBenchmarkRun(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F21PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F21_EVENT_TYPE,
        source: '/api/v2/documenso/edge-caching',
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
    createBenchmarkRun,
    getBenchmarkRun,
    listBenchmarkRuns,
    updateBenchmarkRun,
    deleteBenchmarkRun,
    formatSseForBenchmarkRun,
  };
};

class FlightLimit extends Error {}

export const singleflight = <T>(capacity = 256) => {
  if (!Number.isSafeInteger(capacity) || capacity < 1) {
    throw new RangeError('Invalid request capacity');
  }
  const pending = new Map<string, Promise<T>>();
  const read = (key: string, load: () => Promise<T>) => {
    const current = pending.get(key);
    if (current) {
      return current;
    }
    if (pending.size >= capacity) {
      return Promise.reject<T>(new FlightLimit('Concurrent read limit reached'));
    }
    const request = Promise.resolve()
      .then(load)
      .finally(() => {
        if (pending.get(key) === request) {
          pending.delete(key);
        }
      });
    pending.set(key, request);
    return request;
  };
  return Object.assign(read, { invalidate: (key: string) => pending.delete(key) });
};
