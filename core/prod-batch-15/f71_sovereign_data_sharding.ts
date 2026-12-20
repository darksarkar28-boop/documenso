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

export const F71_FEATURE_CODE = 'R33-F71';
export const F71_EVENT_TYPE = 'com.signet.r33.sovereign_regional_data_sharding.v1';

export const f71RegionSchema = z.enum(['EU_FRANKFURT', 'IN_MUMBAI', 'US_VIRGINIA', 'JP_TOKYO', 'CH_ZURICH']);

export const f71CreateSchema = z.object({
  shardClusterId: z.string().min(2).max(64),
  primaryRegion: f71RegionSchema,
  backupRegion: f71RegionSchema,
  strictSovereigntyLock: z.boolean().default(true),
  kmsKeyArn: z.string().min(8).max(256),
});

export const f71UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['SHARD_PINNED', 'REBALANCING', 'READ_ONLY_DRAIN', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F71Region = z.infer<typeof f71RegionSchema>;
export type F71CreateInput = z.infer<typeof f71CreateSchema>;
export type F71UpdateInput = z.infer<typeof f71UpdateSchema>;

export type F71PayloadState = {
  shardClusterId: string;
  primaryRegion: F71Region;
  backupRegion: F71Region;
  strictSovereigntyLock: boolean;
  kmsKeyArn: string;
  shardRoutingDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F71ServiceResult<TData> =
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

export const validateSovereignShardPolicy = (input: {
  primaryRegion: F71Region;
  backupRegion: F71Region;
  strictSovereigntyLock: boolean;
}): { ok: true } | { ok: false; status: 403; code: string; message: string } => {
  if (input.strictSovereigntyLock && input.backupRegion !== input.primaryRegion) {
    return {
      ok: false,
      status: 403,
      code: 'CROSS_BORDER_REPLICATION_FORBIDDEN',
      message: 'Strict sovereignty lock forbids replicating shards across different regions',
    };
  }

  return { ok: true };
};

export const createF71SovereignShardService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createShardPolicy = async (
    principal: ProdPrincipal,
    rawInput: F71CreateInput,
    idempotencyKey: string,
  ): Promise<
    F71ServiceResult<{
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
        message: 'Sovereign data sharding service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for sovereign regional data sharding',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const policy = validateSovereignShardPolicy(rawInput);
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
    const shardRoutingDigestHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.shardClusterId}:${rawInput.primaryRegion}:${rawInput.backupRegion}:${rawInput.kmsKeyArn}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'SHARD_PINNED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F71_EVENT_TYPE,
      source: '/api/v2/documenso/sovereign-data-sharding',
      subject: rawInput.shardClusterId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        shardClusterId: rawInput.shardClusterId,
        primaryRegion: rawInput.primaryRegion,
        backupRegion: rawInput.backupRegion,
        strictSovereigntyLock: rawInput.strictSovereigntyLock,
        shardRoutingDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F71PayloadState = {
      shardClusterId: rawInput.shardClusterId,
      primaryRegion: rawInput.primaryRegion,
      backupRegion: rawInput.backupRegion,
      strictSovereigntyLock: rawInput.strictSovereigntyLock,
      kmsKeyArn: rawInput.kmsKeyArn,
      shardRoutingDigestHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'SHARD_PINNED',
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
          message: 'Idempotency-Key was already used with a different sovereign shard policy payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F71PayloadState>;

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

  const getShardPolicy = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F71ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Sovereign shard policy not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F71PayloadState>;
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

  const listShardPolicies = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F71ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateShardPolicy = async (
    principal: ProdPrincipal,
    id: string,
    input: F71UpdateInput,
  ): Promise<
    F71ServiceResult<{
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
        message: 'Sovereign shard policy not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F71PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F71_EVENT_TYPE,
      source: '/api/v2/documenso/sovereign-data-sharding',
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

    const nextPayload: F71PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the shard policy and retry'
            : 'Sovereign shard policy not found',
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

  const deleteShardPolicy = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F71ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Sovereign shard policy not found or already deleted',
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

  const formatSseForShardPolicy = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F71ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getShardPolicy(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F71PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F71_EVENT_TYPE,
        source: '/api/v2/documenso/sovereign-data-sharding',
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
    createShardPolicy,
    getShardPolicy,
    listShardPolicies,
    updateShardPolicy,
    deleteShardPolicy,
    formatSseForShardPolicy,
  };
};
