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

export const F32_FEATURE_CODE = 'R33-F32';
export const F32_EVENT_TYPE = 'com.signet.r33.sandboxed_plugin_marketplace_hook_runtime.v1';

const FORBIDDEN_CAPABILITIES = new Set(['fs:write', 'net:unrestricted', 'env:secrets', 'process:exec']);

export const f32CreateSchema = z.object({
  pluginSlug: z
    .string()
    .min(2)
    .max(64)
    .regex(/^[a-z0-9-]+$/),
  pluginVersion: z.string().min(1).max(32),
  hookEvent: z.enum(['envelope.pre_send', 'envelope.post_sign', 'recipient.verified', 'template.imported']),
  requestedCapabilities: z.array(z.string().min(2).max(64)).min(1).max(15),
  coldStartMs: z.number().nonnegative().default(9),
});

export const f32UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['INSTALLED', 'ENABLED', 'PAUSED', 'UNINSTALLED']),
  note: z.string().max(512).optional(),
});

export type F32CreateInput = z.infer<typeof f32CreateSchema>;
export type F32UpdateInput = z.infer<typeof f32UpdateSchema>;

export type F32PayloadState = {
  pluginSlug: string;
  pluginVersion: string;
  hookEvent: F32CreateInput['hookEvent'];
  grantedCapabilities: string[];
  coldStartMs: number;
  withinSla: boolean;
  manifestAttestationHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F32ServiceResult<TData> =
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

export const evaluatePluginCapabilityManifest = (
  requestedCapabilities: readonly string[],
): { ok: true; granted: string[] } | { ok: false; deniedCapability: string } => {
  for (const cap of requestedCapabilities) {
    if (FORBIDDEN_CAPABILITIES.has(cap.toLowerCase())) {
      return {
        ok: false,
        deniedCapability: cap,
      };
    }
  }

  return {
    ok: true,
    granted: Array.from(new Set(requestedCapabilities)).sort(),
  };
};

export const createF32PluginRuntimeService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createInstalledExtension = async (
    principal: ProdPrincipal,
    rawInput: F32CreateInput,
    idempotencyKey: string,
  ): Promise<
    F32ServiceResult<{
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
        message: 'Sandboxed plugin runtime is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for plugin runtime installation',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const capEval = evaluatePluginCapabilityManifest(rawInput.requestedCapabilities);
    if (!capEval.ok) {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN_PLUGIN_CAPABILITY',
        message: `Plugin capability "${capEval.deniedCapability}" is forbidden in sandboxed runtime`,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const withinSla = rawInput.coldStartMs < 20;
    const requestHash = computePayloadHash({
      pluginSlug: rawInput.pluginSlug,
      pluginVersion: rawInput.pluginVersion,
      hookEvent: rawInput.hookEvent,
      grantedCapabilities: capEval.granted,
    });

    const manifestAttestationHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.pluginSlug}:${rawInput.pluginVersion}:${requestHash}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'INSTALLED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F32_EVENT_TYPE,
      source: '/api/v2/documenso/plugin-runtime',
      subject: `${rawInput.pluginSlug}@${rawInput.pluginVersion}`,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        pluginSlug: rawInput.pluginSlug,
        hookEvent: rawInput.hookEvent,
        grantedCapabilities: capEval.granted,
        withinSla,
        manifestAttestationHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F32PayloadState = {
      pluginSlug: rawInput.pluginSlug,
      pluginVersion: rawInput.pluginVersion,
      hookEvent: rawInput.hookEvent,
      grantedCapabilities: capEval.granted,
      coldStartMs: rawInput.coldStartMs,
      withinSla,
      manifestAttestationHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'INSTALLED',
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
          message: 'Idempotency-Key was already used with a different plugin runtime payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F32PayloadState>;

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

  const getInstalledExtension = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F32ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Installed plugin record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F32PayloadState>;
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

  const listInstalledExtensions = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F32ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateInstalledExtension = async (
    principal: ProdPrincipal,
    id: string,
    input: F32UpdateInput,
  ): Promise<
    F32ServiceResult<{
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
        message: 'Installed plugin record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F32PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F32_EVENT_TYPE,
      source: '/api/v2/documenso/plugin-runtime',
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

    const nextPayload: F32PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the plugin record and retry'
            : 'Installed plugin record not found',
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

  const deleteInstalledExtension = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F32ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Installed plugin record not found or already deleted',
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

  const formatSseForInstalledExtension = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F32ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getInstalledExtension(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F32PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F32_EVENT_TYPE,
        source: '/api/v2/documenso/plugin-runtime',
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
    createInstalledExtension,
    getInstalledExtension,
    listInstalledExtensions,
    updateInstalledExtension,
    deleteInstalledExtension,
    formatSseForInstalledExtension,
  };
};
