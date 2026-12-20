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

export const F63_FEATURE_CODE = 'R33-F63';
export const F63_EVENT_TYPE = 'com.signet.r33.p7_hr_offer_clinical_consent_packs.v1';

export const f63CreateSchema = z.object({
  packType: z.enum(['HR_OFFER_PACK', 'CLINICAL_CONSENT_PACK']),
  recipientEmail: z.string().email(),
  documentTemplateIds: z.array(z.string().min(2).max(64)).min(1).max(15),
  irbOrHipaaDisclosureAccepted: z.boolean().default(false),
  witnessRequired: z.boolean().default(false),
});

export const f63UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['PACK_DISPATCHED', 'PARTIALLY_SIGNED', 'COMPLETED', 'WITHDRAWN', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F63CreateInput = z.infer<typeof f63CreateSchema>;
export type F63UpdateInput = z.infer<typeof f63UpdateSchema>;

export type F63ComplianceResult =
  | {
      ok: true;
    }
  | {
      ok: false;
      code: 'CLINICAL_DISCLOSURE_REQUIRED';
      message: string;
    };

export type F63PayloadState = {
  packType: F63CreateInput['packType'];
  recipientEmail: string;
  documentTemplateIds: string[];
  irbOrHipaaDisclosureAccepted: boolean;
  witnessRequired: boolean;
  packManifestDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F63ServiceResult<TData> =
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

export const validateConsentPackCompliance = (
  input: Pick<F63CreateInput, 'packType' | 'irbOrHipaaDisclosureAccepted'>,
): F63ComplianceResult => {
  if (input.packType === 'CLINICAL_CONSENT_PACK' && !input.irbOrHipaaDisclosureAccepted) {
    return {
      ok: false,
      code: 'CLINICAL_DISCLOSURE_REQUIRED',
      message: 'Clinical consent packs require IRB or HIPAA disclosure acceptance before dispatch',
    };
  }

  return {
    ok: true,
  };
};

export const createF63ConsentPackService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createConsentPack = async (
    principal: ProdPrincipal,
    rawInput: F63CreateInput,
    idempotencyKey: string,
  ): Promise<
    F63ServiceResult<{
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
        message: 'HR offer & clinical consent packs service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for HR offer & clinical consent packs',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const compliance = validateConsentPackCompliance(rawInput);
    if (!compliance.ok) {
      return {
        ok: false,
        status: 403,
        code: compliance.code,
        message: compliance.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const initialStatus = 'PACK_DISPATCHED';

    const requestHash = computePayloadHash({
      packType: rawInput.packType,
      recipientEmail: rawInput.recipientEmail,
      documentTemplateIds: rawInput.documentTemplateIds,
      irbOrHipaaDisclosureAccepted: rawInput.irbOrHipaaDisclosureAccepted,
      witnessRequired: rawInput.witnessRequired,
    });

    const packManifestDigestHex = hmacSha256Hex(
      [
        principal.tenantId,
        rawInput.packType,
        rawInput.recipientEmail,
        rawInput.documentTemplateIds.join(','),
        String(rawInput.irbOrHipaaDisclosureAccepted),
        String(rawInput.witnessRequired),
      ].join(':'),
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
      type: F63_EVENT_TYPE,
      source: '/api/v2/documenso/hr-clinical-consent-packs',
      subject: rawInput.recipientEmail,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        packType: rawInput.packType,
        recipientEmail: rawInput.recipientEmail,
        templateCount: rawInput.documentTemplateIds.length,
        irbOrHipaaDisclosureAccepted: rawInput.irbOrHipaaDisclosureAccepted,
        witnessRequired: rawInput.witnessRequired,
        packManifestDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F63PayloadState = {
      packType: rawInput.packType,
      recipientEmail: rawInput.recipientEmail,
      documentTemplateIds: rawInput.documentTemplateIds,
      irbOrHipaaDisclosureAccepted: rawInput.irbOrHipaaDisclosureAccepted,
      witnessRequired: rawInput.witnessRequired,
      packManifestDigestHex,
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
          message: 'Idempotency-Key was already used with a different consent pack payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F63PayloadState>;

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

  const getConsentPack = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F63ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Consent pack not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F63PayloadState>;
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

  const listConsentPacks = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F63ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateConsentPack = async (
    principal: ProdPrincipal,
    id: string,
    input: F63UpdateInput,
  ): Promise<
    F63ServiceResult<{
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
        message: 'Consent pack not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F63PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F63_EVENT_TYPE,
      source: '/api/v2/documenso/hr-clinical-consent-packs',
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

    const nextPayload: F63PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the consent pack and retry'
            : 'Consent pack not found',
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

  const deleteConsentPack = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F63ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Consent pack not found or already deleted',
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

  const formatSseForConsentPack = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F63ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getConsentPack(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F63PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F63_EVENT_TYPE,
        source: '/api/v2/documenso/hr-clinical-consent-packs',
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
    createConsentPack,
    getConsentPack,
    listConsentPacks,
    updateConsentPack,
    deleteConsentPack,
    formatSseForConsentPack,
  };
};
