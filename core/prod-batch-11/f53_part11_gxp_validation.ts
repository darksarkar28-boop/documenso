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

export const F53_FEATURE_CODE = 'R33-F53';
export const F53_EVENT_TYPE = 'com.signet.r33.21_cfr_part_11_gxp_validation_pack.v1';

export const f53CreateSchema = z.object({
  envelopeId: z.string().min(2).max(128),
  signerMeaning: z.enum(['AUTHORSHIP', 'APPROVAL', 'QA_REVIEW', 'CLINICAL_INVESTIGATOR']),
  dualFactorVerified: z.boolean(),
  mfaFactor: z.enum(['PASSWORD_PLUS_TOTP', 'WEBAUTHN_PASSKEY', 'SMARTCARD_PIN']),
  rfc3161TsaTokenHex: z.string().regex(/^[a-f0-9]{64}$/),
  includeIqOqPqPack: z.boolean().default(true),
});

export const f53UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['PART11_SIGNED', 'GXP_PACK_EXPORTED', 'VOIDED_WITH_REASON', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F53CreateInput = z.infer<typeof f53CreateSchema>;
export type F53UpdateInput = z.infer<typeof f53UpdateSchema>;

export type F53PayloadState = {
  envelopeId: string;
  signerMeaning: F53CreateInput['signerMeaning'];
  mfaFactor: F53CreateInput['mfaFactor'];
  rfc3161TsaTokenHex: string;
  includeIqOqPqPack: boolean;
  regulation: 'FDA_21_CFR_PART_11';
  gxpManifestChecksumHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F53ServiceResult<TData> =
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

export const verifyPart11ComplianceRequirements = (input: {
  dualFactorVerified: boolean;
  rfc3161TsaTokenHex: string;
}): { ok: true } | { ok: false; code: 'PART11_DUAL_FACTOR_REQUIRED'; message: string } => {
  if (!input.dualFactorVerified) {
    return {
      ok: false,
      code: 'PART11_DUAL_FACTOR_REQUIRED',
      message: 'FDA 21 CFR Part 11 signing strictly requires verified dual-factor re-authentication',
    };
  }

  return { ok: true };
};

export const createF53Part11GxpValidationService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createPart11Pack = async (
    principal: ProdPrincipal,
    rawInput: F53CreateInput,
    idempotencyKey: string,
  ): Promise<
    F53ServiceResult<{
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
        message: '21 CFR Part 11 GxP validation service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for 21 CFR Part 11 GxP validation',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const check = verifyPart11ComplianceRequirements({
      dualFactorVerified: rawInput.dualFactorVerified,
      rfc3161TsaTokenHex: rawInput.rfc3161TsaTokenHex,
    });
    if (!check.ok) {
      return {
        ok: false,
        status: 403,
        code: check.code,
        message: check.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const requestHash = computePayloadHash({
      envelopeId: rawInput.envelopeId,
      signerMeaning: rawInput.signerMeaning,
      mfaFactor: rawInput.mfaFactor,
      rfc3161TsaTokenHex: rawInput.rfc3161TsaTokenHex,
    });

    const gxpManifestChecksumHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.envelopeId}:${rawInput.signerMeaning}:${rawInput.rfc3161TsaTokenHex}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'PART11_SIGNED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F53_EVENT_TYPE,
      source: '/api/v2/documenso/part11-gxp-validation',
      subject: rawInput.envelopeId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        envelopeId: rawInput.envelopeId,
        signerMeaning: rawInput.signerMeaning,
        regulation: 'FDA_21_CFR_PART_11',
        gxpManifestChecksumHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F53PayloadState = {
      envelopeId: rawInput.envelopeId,
      signerMeaning: rawInput.signerMeaning,
      mfaFactor: rawInput.mfaFactor,
      rfc3161TsaTokenHex: rawInput.rfc3161TsaTokenHex,
      includeIqOqPqPack: rawInput.includeIqOqPqPack,
      regulation: 'FDA_21_CFR_PART_11',
      gxpManifestChecksumHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'PART11_SIGNED',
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
          message: 'Idempotency-Key was already used with a different 21 CFR Part 11 payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F53PayloadState>;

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

  const getPart11Pack = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F53ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: '21 CFR Part 11 GxP pack not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F53PayloadState>;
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

  const listPart11Packs = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F53ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updatePart11Pack = async (
    principal: ProdPrincipal,
    id: string,
    input: F53UpdateInput,
  ): Promise<
    F53ServiceResult<{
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
        message: '21 CFR Part 11 GxP pack not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F53PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F53_EVENT_TYPE,
      source: '/api/v2/documenso/part11-gxp-validation',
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

    const nextPayload: F53PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the Part 11 pack and retry'
            : '21 CFR Part 11 GxP pack not found',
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

  const deletePart11Pack = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F53ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: '21 CFR Part 11 GxP pack not found or already deleted',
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

  const formatSseForPart11Pack = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F53ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getPart11Pack(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F53PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F53_EVENT_TYPE,
        source: '/api/v2/documenso/part11-gxp-validation',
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
    createPart11Pack,
    getPart11Pack,
    listPart11Packs,
    updatePart11Pack,
    deletePart11Pack,
    formatSseForPart11Pack,
  };
};
