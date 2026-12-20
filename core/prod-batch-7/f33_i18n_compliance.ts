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

export const F33_FEATURE_CODE = 'R33-F33';
export const F33_EVENT_TYPE = 'com.signet.r33.full_i18n_rtl_regional_compliance_pack.v1';

const RTL_LOCALES = new Set(['ar', 'he', 'fa', 'ur']);
const BUNDLE_SLA_BYTES_LIMIT = 15360;

export const f33CreateSchema = z.object({
  locale: z.string().min(2).max(16),
  complianceRegion: z.enum(['EU_GDPR', 'MENA_RTL', 'APAC_PIPL', 'US_ESIGN']),
  messages: z.record(z.string(), z.string()),
  estimatedGzipBytes: z.number().int().nonnegative().default(8192),
});

export const f33UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['COMPILED', 'PUBLISHED', 'DEPRECATED']),
  note: z.string().max(512).optional(),
});

export type F33CreateInput = z.infer<typeof f33CreateSchema>;
export type F33UpdateInput = z.infer<typeof f33UpdateSchema>;

export type F33Direction = 'rtl' | 'ltr';

export type F33IcuValidationResult =
  | {
      ok: true;
    }
  | {
      ok: false;
      invalidKey: string;
    };

export type F33PayloadState = {
  locale: string;
  complianceRegion: F33CreateInput['complianceRegion'];
  direction: F33Direction;
  messages: Record<string, string>;
  messageCount: number;
  estimatedGzipBytes: number;
  withinBundleSla: boolean;
  bundleSignatureHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F33ServiceResult<TData> =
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

export const detectLocaleDirection = (locale: string): F33Direction => {
  const baseLanguage = locale.split('-')[0]?.toLowerCase() ?? '';
  if (RTL_LOCALES.has(baseLanguage)) {
    return 'rtl';
  }

  return 'ltr';
};

export const validateIcuMessages = (messages: Readonly<Record<string, string>>): F33IcuValidationResult => {
  for (const [key, value] of Object.entries(messages)) {
    let braceDepth = 0;

    for (let i = 0; i < value.length; i += 1) {
      const char = value[i];
      if (char === '{') {
        braceDepth += 1;
      } else if (char === '}') {
        braceDepth -= 1;
        if (braceDepth < 0) {
          return {
            ok: false,
            invalidKey: key,
          };
        }
      }
    }

    if (braceDepth !== 0) {
      return {
        ok: false,
        invalidKey: key,
      };
    }
  }

  return {
    ok: true,
  };
};

export const createF33I18nComplianceService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createOverrideBundle = async (
    principal: ProdPrincipal,
    rawInput: F33CreateInput,
    idempotencyKey: string,
  ): Promise<
    F33ServiceResult<{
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
        message: 'i18n compliance bundle service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for i18n compliance bundle operations',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const icuCheck = validateIcuMessages(rawInput.messages);
    if (!icuCheck.ok) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_ICU_SYNTAX',
        message: `Unbalanced ICU braces detected in message key "${icuCheck.invalidKey}"`,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const direction = detectLocaleDirection(rawInput.locale);
    const withinBundleSla = rawInput.estimatedGzipBytes < BUNDLE_SLA_BYTES_LIMIT;
    const messageCount = Object.keys(rawInput.messages).length;

    const requestHash = computePayloadHash({
      locale: rawInput.locale,
      complianceRegion: rawInput.complianceRegion,
      messages: rawInput.messages,
      estimatedGzipBytes: rawInput.estimatedGzipBytes,
    });

    const bundleSignatureHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.locale}:${rawInput.complianceRegion}:${requestHash}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'COMPILED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F33_EVENT_TYPE,
      source: '/api/v2/documenso/i18n-compliance',
      subject: rawInput.locale,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        locale: rawInput.locale,
        complianceRegion: rawInput.complianceRegion,
        direction,
        messageCount,
        estimatedGzipBytes: rawInput.estimatedGzipBytes,
        withinBundleSla,
        bundleSignatureHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F33PayloadState = {
      locale: rawInput.locale,
      complianceRegion: rawInput.complianceRegion,
      direction,
      messages: rawInput.messages,
      messageCount,
      estimatedGzipBytes: rawInput.estimatedGzipBytes,
      withinBundleSla,
      bundleSignatureHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'COMPILED',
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
          message: 'Idempotency-Key was already used with a different i18n compliance bundle payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F33PayloadState>;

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

  const getOverrideBundle = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F33ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'i18n compliance bundle record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F33PayloadState>;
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

  const listOverrideBundles = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F33ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateOverrideBundle = async (
    principal: ProdPrincipal,
    id: string,
    input: F33UpdateInput,
  ): Promise<
    F33ServiceResult<{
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
        message: 'i18n compliance bundle record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F33PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F33_EVENT_TYPE,
      source: '/api/v2/documenso/i18n-compliance',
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

    const nextPayload: F33PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the i18n compliance bundle and retry'
            : 'i18n compliance bundle record not found',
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

  const deleteOverrideBundle = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F33ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'i18n compliance bundle record not found or already deleted',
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

  const formatSseForOverrideBundle = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F33ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getOverrideBundle(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F33PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F33_EVENT_TYPE,
        source: '/api/v2/documenso/i18n-compliance',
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
    createOverrideBundle,
    getOverrideBundle,
    listOverrideBundles,
    updateOverrideBundle,
    deleteOverrideBundle,
    formatSseForOverrideBundle,
  };
};
