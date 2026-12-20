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

export const F36_FEATURE_CODE = 'R33-F36';
export const F36_EVENT_TYPE = 'com.signet.r33.active_active_multi_region_geo_replication.v1';

const ALLOWED_REGIONS = ['us-east-1', 'eu-central-1', 'ap-south-1', 'ap-southeast-1'] as const;
const ALLOWED_REGION_SET = new Set<string>(ALLOWED_REGIONS);

export const f36RegionSchema = z.enum(ALLOWED_REGIONS);
export const f36RoutingModeSchema = z.enum(['GEO_DNS_LOWEST_RTT', 'HOME_REGION_PINNED', 'ACTIVE_ACTIVE_QUORUM']);

export const f36CreateSchema = z.object({
  homeRegion: f36RegionSchema,
  replicaRegions: z.array(f36RegionSchema).min(1).max(4),
  routingMode: f36RoutingModeSchema,
  edgeTtfbMs: z.number().nonnegative().default(42),
});

export const f36UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['ROUTING', 'REPLICATING', 'FAILOVER_ACTIVE', 'DRAINED']),
  note: z.string().max(512).optional(),
});

export type F36Region = z.infer<typeof f36RegionSchema>;
export type F36RoutingMode = z.infer<typeof f36RoutingModeSchema>;
export type F36CreateInput = z.infer<typeof f36CreateSchema>;
export type F36UpdateInput = z.infer<typeof f36UpdateSchema>;

export type F36RoutingPlan = {
  homeRegion: string;
  activeReplicas: string[];
  quorumSize: number;
  readYourWritesSafe: boolean;
};

export type F36PayloadState = {
  homeRegion: F36Region;
  activeReplicas: string[];
  routingMode: F36RoutingMode;
  quorumSize: number;
  readYourWritesSafe: boolean;
  edgeTtfbMs: number;
  withinTtfbSla: boolean;
  directorySignatureHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F36ServiceResult<TData> =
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

export const resolveRegionRoutingPlan = (
  homeRegion: string,
  replicaRegions: readonly string[],
  routingMode: F36RoutingMode,
):
  | ({ ok: true } & F36RoutingPlan)
  | { ok: false; code: 'INVALID_HOME_REGION' | 'NO_DISTINCT_REPLICAS'; message: string } => {
  if (!ALLOWED_REGION_SET.has(homeRegion)) {
    return {
      ok: false,
      code: 'INVALID_HOME_REGION',
      message: `Home region "${homeRegion}" is not allowed for active-active geo-replication`,
    };
  }

  const replicaSet = new Set<string>();
  for (const region of replicaRegions) {
    if (ALLOWED_REGION_SET.has(region)) {
      replicaSet.add(region);
    }
  }

  if (routingMode === 'ACTIVE_ACTIVE_QUORUM') {
    replicaSet.add(homeRegion);
  } else {
    replicaSet.delete(homeRegion);
  }

  const activeReplicas = Array.from(replicaSet).sort();

  if (routingMode !== 'ACTIVE_ACTIVE_QUORUM' && activeReplicas.length === 0) {
    return {
      ok: false,
      code: 'NO_DISTINCT_REPLICAS',
      message: `Routing mode "${routingMode}" requires at least one distinct replica region outside "${homeRegion}"`,
    };
  }

  const total = routingMode === 'ACTIVE_ACTIVE_QUORUM' ? activeReplicas.length : activeReplicas.length + 1;
  const quorumSize = Math.floor(total / 2) + 1;
  const readYourWritesSafe = routingMode === 'HOME_REGION_PINNED' || routingMode === 'ACTIVE_ACTIVE_QUORUM';

  return {
    ok: true,
    homeRegion,
    activeReplicas,
    quorumSize,
    readYourWritesSafe,
  };
};

export const createF36MultiRegionService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createShardRoute = async (
    principal: ProdPrincipal,
    rawInput: F36CreateInput,
    idempotencyKey: string,
  ): Promise<
    F36ServiceResult<{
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
        message: 'Multi-region routing directory is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for multi-region shard routing',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const plan = resolveRegionRoutingPlan(rawInput.homeRegion, rawInput.replicaRegions, rawInput.routingMode);
    if (!plan.ok) {
      return {
        ok: false,
        status: 400,
        code: plan.code,
        message: plan.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const withinTtfbSla = rawInput.edgeTtfbMs < 80;
    const requestHash = computePayloadHash({
      homeRegion: plan.homeRegion,
      activeReplicas: plan.activeReplicas,
      routingMode: rawInput.routingMode,
      quorumSize: plan.quorumSize,
      readYourWritesSafe: plan.readYourWritesSafe,
    });

    const directorySignatureHex = hmacSha256Hex(
      `${principal.tenantId}:${plan.homeRegion}:${plan.activeReplicas.join(',')}:${requestHash}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'ROUTING',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F36_EVENT_TYPE,
      source: '/api/v2/documenso/multi-region',
      subject: `${principal.tenantId}:${plan.homeRegion}`,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        homeRegion: plan.homeRegion,
        activeReplicas: plan.activeReplicas,
        routingMode: rawInput.routingMode,
        quorumSize: plan.quorumSize,
        readYourWritesSafe: plan.readYourWritesSafe,
        withinTtfbSla,
        directorySignatureHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F36PayloadState = {
      homeRegion: rawInput.homeRegion,
      activeReplicas: plan.activeReplicas,
      routingMode: rawInput.routingMode,
      quorumSize: plan.quorumSize,
      readYourWritesSafe: plan.readYourWritesSafe,
      edgeTtfbMs: rawInput.edgeTtfbMs,
      withinTtfbSla,
      directorySignatureHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'ROUTING',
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
          message: 'Idempotency-Key was already used with a different multi-region shard route payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F36PayloadState>;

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

  const getShardRoute = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F36ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Shard route record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F36PayloadState>;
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

  const listShardRoutes = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F36ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateShardRoute = async (
    principal: ProdPrincipal,
    id: string,
    input: F36UpdateInput,
  ): Promise<
    F36ServiceResult<{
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
        message: 'Shard route record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F36PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F36_EVENT_TYPE,
      source: '/api/v2/documenso/multi-region',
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

    const nextPayload: F36PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the shard route record and retry'
            : 'Shard route record not found',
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

  const deleteShardRoute = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F36ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Shard route record not found or already deleted',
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

  const formatSseForShardRoute = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F36ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getShardRoute(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F36PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F36_EVENT_TYPE,
        source: '/api/v2/documenso/multi-region',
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
    createShardRoute,
    getShardRoute,
    listShardRoutes,
    updateShardRoute,
    deleteShardRoute,
    formatSseForShardRoute,
  };
};
