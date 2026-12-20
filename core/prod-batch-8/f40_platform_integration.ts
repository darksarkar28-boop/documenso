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

export const F40_FEATURE_CODE = 'R33-F40';
export const F40_EVENT_TYPE = 'com.signet.r33.final_platform_integration_p2_signet_document_cl.v1';

export const f40CreateSchema = z.object({
  platformId: z.enum(['P2_SIGNET_DOCUMENT_CLOUD', 'P1_MERIDIAN_REVENUE_OS', 'P7_VITATALENT_HEALTH_CLOUD']),
  participatingRepos: z
    .array(z.enum(['R01', 'R22', 'R24', 'R33', 'R34', 'R35', 'R38', 'R43']))
    .min(1)
    .max(8),
  zedToken: z.string().min(4).max(128),
  peerAvailable: z.boolean().default(true),
  hopOverheadMs: z.number().nonnegative().default(14),
  fallbackSwitchMs: z.number().nonnegative().default(180),
});

export const f40UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['BOUND', 'STANDALONE_FALLBACK', 'DEGRADED', 'UNBOUND']),
  note: z.string().max(512).optional(),
});

export type F40CreateInput = z.infer<typeof f40CreateSchema>;
export type F40UpdateInput = z.infer<typeof f40UpdateSchema>;

export type F40PayloadState = {
  platformId: F40CreateInput['platformId'];
  participatingRepos: F40CreateInput['participatingRepos'];
  zedTokenHashHex: string;
  bindingMode: 'FEDERATED_PLATFORM' | 'STANDALONE_LOCAL_FALLBACK';
  withinHopSla: boolean;
  withinFallbackSla: boolean;
  bindingAttestationHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F40ServiceResult<TData> =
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

export const resolvePlatformBindingMode = (input: {
  peerAvailable: boolean;
  hopOverheadMs: number;
  fallbackSwitchMs: number;
}): {
  bindingMode: 'FEDERATED_PLATFORM' | 'STANDALONE_LOCAL_FALLBACK';
  withinHopSla: boolean;
  withinFallbackSla: boolean;
  status: 'BOUND' | 'STANDALONE_FALLBACK';
} => {
  const withinHopSla = input.hopOverheadMs < 25;
  const withinFallbackSla = input.fallbackSwitchMs < 500;

  if (!input.peerAvailable) {
    return {
      bindingMode: 'STANDALONE_LOCAL_FALLBACK',
      withinHopSla,
      withinFallbackSla,
      status: 'STANDALONE_FALLBACK',
    };
  }

  return {
    bindingMode: 'FEDERATED_PLATFORM',
    withinHopSla,
    withinFallbackSla,
    status: 'BOUND',
  };
};

export const createF40PlatformIntegrationService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createIntegrationBinding = async (
    principal: ProdPrincipal,
    rawInput: F40CreateInput,
    idempotencyKey: string,
  ): Promise<
    F40ServiceResult<{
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
        message: 'Platform integration binding service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for platform integration bindings',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const resolved = resolvePlatformBindingMode({
      peerAvailable: rawInput.peerAvailable,
      hopOverheadMs: rawInput.hopOverheadMs,
      fallbackSwitchMs: rawInput.fallbackSwitchMs,
    });

    const sortedRepos = Array.from(new Set(rawInput.participatingRepos)).sort();
    const zedTokenHashHex = hmacSha256Hex(rawInput.zedToken, deps.getSigningSecret());
    const requestHash = computePayloadHash({
      platformId: rawInput.platformId,
      participatingRepos: sortedRepos,
      bindingMode: resolved.bindingMode,
      zedTokenHashHex,
    });

    const bindingAttestationHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.platformId}:${resolved.bindingMode}:${requestHash}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: resolved.status,
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F40_EVENT_TYPE,
      source: '/api/v2/documenso/platform-integration',
      subject: `${rawInput.platformId}:${resolved.bindingMode}`,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        platformId: rawInput.platformId,
        participatingRepos: sortedRepos,
        bindingMode: resolved.bindingMode,
        withinHopSla: resolved.withinHopSla,
        withinFallbackSla: resolved.withinFallbackSla,
        bindingAttestationHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F40PayloadState = {
      platformId: rawInput.platformId,
      participatingRepos: sortedRepos as F40CreateInput['participatingRepos'],
      zedTokenHashHex,
      bindingMode: resolved.bindingMode,
      withinHopSla: resolved.withinHopSla,
      withinFallbackSla: resolved.withinFallbackSla,
      bindingAttestationHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: resolved.status,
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
          message: 'Idempotency-Key was already used with a different platform integration binding payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F40PayloadState>;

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

  const getIntegrationBinding = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F40ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Platform integration binding not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F40PayloadState>;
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

  const listIntegrationBindings = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F40ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateIntegrationBinding = async (
    principal: ProdPrincipal,
    id: string,
    input: F40UpdateInput,
  ): Promise<
    F40ServiceResult<{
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
        message: 'Platform integration binding not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F40PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F40_EVENT_TYPE,
      source: '/api/v2/documenso/platform-integration',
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

    const nextPayload: F40PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the integration binding and retry'
            : 'Platform integration binding not found',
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

  const deleteIntegrationBinding = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F40ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Platform integration binding not found or already deleted',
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

  const formatSseForIntegrationBinding = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F40ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getIntegrationBinding(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F40PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F40_EVENT_TYPE,
        source: '/api/v2/documenso/platform-integration',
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
    createIntegrationBinding,
    getIntegrationBinding,
    listIntegrationBindings,
    updateIntegrationBinding,
    deleteIntegrationBinding,
    formatSseForIntegrationBinding,
  };
};
