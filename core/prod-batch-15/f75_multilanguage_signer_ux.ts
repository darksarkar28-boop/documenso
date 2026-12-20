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

export const F75_FEATURE_CODE = 'R33-F75';
export const F75_EVENT_TYPE = 'com.signet.r33.multi_language_signer_ux_45_locales.v1';

export const F75_SUPPORTED_LOCALES = [
  'en-US',
  'en-GB',
  'es-ES',
  'es-MX',
  'fr-FR',
  'fr-CA',
  'de-DE',
  'de-CH',
  'it-IT',
  'pt-BR',
  'pt-PT',
  'nl-NL',
  'sv-SE',
  'no-NO',
  'da-DK',
  'fi-FI',
  'pl-PL',
  'cs-CZ',
  'sk-SK',
  'hu-HU',
  'ro-RO',
  'bg-BG',
  'el-GR',
  'tr-TR',
  'ru-RU',
  'uk-UA',
  'ar-SA',
  'ar-AE',
  'he-IL',
  'fa-IR',
  'ur-PK',
  'hi-IN',
  'pa-IN',
  'bn-IN',
  'ta-IN',
  'te-IN',
  'mr-IN',
  'gu-IN',
  'zh-CN',
  'zh-TW',
  'ja-JP',
  'ko-KR',
  'vi-VN',
  'th-TH',
  'id-ID',
  'ms-MY',
] as const;

export const F75_RTL_PREFIXES = ['ar-', 'he-', 'fa-', 'ur-'] as const;

export const f75CreateSchema = z.object({
  envelopeId: z.string().min(2).max(128),
  signerLocale: z.string().min(4).max(16),
  rtlLayoutEnabled: z.boolean().default(false),
  fallbackLocale: z.string().min(4).max(16).default('en-US'),
  localizedCertificateEnabled: z.boolean().default(true),
});

export const f75UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['LOCALE_READY', 'LOCALE_SWITCHED', 'SIGNED_LOCALIZED', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F75CreateInput = z.infer<typeof f75CreateSchema>;
export type F75UpdateInput = z.infer<typeof f75UpdateSchema>;

export type F75PayloadState = {
  envelopeId: string;
  signerLocale: string;
  direction: 'ltr' | 'rtl';
  rtlLayoutEnabled: boolean;
  fallbackLocale: string;
  localizedCertificateEnabled: boolean;
  localeBundleDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F75ServiceResult<TData> =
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

export const validateSignerLocaleConfig = (input: {
  signerLocale: string;
  rtlLayoutEnabled: boolean;
}):
  | { ok: true; direction: 'ltr' | 'rtl' }
  | { ok: false; code: 'UNSUPPORTED_LOCALE' | 'RTL_LAYOUT_REQUIRED'; message: string } => {
  if (!(F75_SUPPORTED_LOCALES as readonly string[]).includes(input.signerLocale)) {
    return {
      ok: false,
      code: 'UNSUPPORTED_LOCALE',
      message: `Locale ${input.signerLocale} is not in the ${F75_SUPPORTED_LOCALES.length}-locale catalog`,
    };
  }

  const isRtl = F75_RTL_PREFIXES.some((prefix) => input.signerLocale.startsWith(prefix));
  if (isRtl && !input.rtlLayoutEnabled) {
    return {
      ok: false,
      code: 'RTL_LAYOUT_REQUIRED',
      message: `RTL locale ${input.signerLocale} requires rtlLayoutEnabled=true`,
    };
  }

  return {
    ok: true,
    direction: isRtl ? 'rtl' : 'ltr',
  };
};

export const createF75MultiLanguageService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createLocaleSession = async (
    principal: ProdPrincipal,
    rawInput: F75CreateInput,
    idempotencyKey: string,
  ): Promise<
    F75ServiceResult<{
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
        message: 'Multi-language signer UX service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for multi-language signer UX',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const validation = validateSignerLocaleConfig({
      signerLocale: rawInput.signerLocale,
      rtlLayoutEnabled: rawInput.rtlLayoutEnabled,
    });
    if (!validation.ok) {
      return {
        ok: false,
        status: 400,
        code: validation.code,
        message: validation.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const requestHash = computePayloadHash(rawInput);
    const localeBundleDigestHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.envelopeId}:${rawInput.signerLocale}:${validation.direction}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'LOCALE_READY',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F75_EVENT_TYPE,
      source: '/api/v2/documenso/multilanguage-signer-ux',
      subject: rawInput.envelopeId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        envelopeId: rawInput.envelopeId,
        signerLocale: rawInput.signerLocale,
        direction: validation.direction,
        localeBundleDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F75PayloadState = {
      envelopeId: rawInput.envelopeId,
      signerLocale: rawInput.signerLocale,
      direction: validation.direction,
      rtlLayoutEnabled: rawInput.rtlLayoutEnabled,
      fallbackLocale: rawInput.fallbackLocale,
      localizedCertificateEnabled: rawInput.localizedCertificateEnabled,
      localeBundleDigestHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'LOCALE_READY',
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
          message: 'Idempotency-Key was already used with a different multi-language UX payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F75PayloadState>;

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

  const getLocaleSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F75ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Multi-language signer session not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F75PayloadState>;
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

  const listLocaleSessions = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F75ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateLocaleSession = async (
    principal: ProdPrincipal,
    id: string,
    input: F75UpdateInput,
  ): Promise<
    F75ServiceResult<{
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
        message: 'Multi-language signer session not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F75PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F75_EVENT_TYPE,
      source: '/api/v2/documenso/multilanguage-signer-ux',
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

    const nextPayload: F75PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the locale session and retry'
            : 'Multi-language signer session not found',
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

  const deleteLocaleSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F75ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Multi-language signer session not found or already deleted',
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

  const formatSseForLocaleSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F75ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getLocaleSession(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F75PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F75_EVENT_TYPE,
        source: '/api/v2/documenso/multilanguage-signer-ux',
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
    createLocaleSession,
    getLocaleSession,
    listLocaleSessions,
    updateLocaleSession,
    deleteLocaleSession,
    formatSseForLocaleSession,
  };
};
