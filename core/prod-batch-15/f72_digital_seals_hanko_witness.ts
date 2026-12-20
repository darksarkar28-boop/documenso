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

export const F72_FEATURE_CODE = 'R33-F72';
export const F72_EVENT_TYPE = 'com.signet.r33.digital_seals_hanko_witness_blocks.v1';

export const f72CreateSchema = z.object({
  envelopeId: z.string().min(2).max(128),
  blockType: z.enum(['CORPORATE_ESEAL', 'HANKO_STAMP', 'WITNESS_BLOCK']),
  signerEmail: z.string().email(),
  witnessEmail: z.string().email().optional(),
  sealImageSha256Hex: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  legalEntityName: z.string().min(2).max(128),
});

export const f72UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['SEAL_ATTESTED', 'WITNESS_VERIFIED', 'REVOKED', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F72CreateInput = z.infer<typeof f72CreateSchema>;
export type F72UpdateInput = z.infer<typeof f72UpdateSchema>;

export type F72PayloadState = {
  envelopeId: string;
  blockType: 'CORPORATE_ESEAL' | 'HANKO_STAMP' | 'WITNESS_BLOCK';
  signerEmail: string;
  witnessEmail?: string;
  sealImageSha256Hex?: string;
  legalEntityName: string;
  sealAttestationDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F72ServiceResult<TData> =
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

export const validateSealAndWitnessBlock = (input: {
  blockType: 'CORPORATE_ESEAL' | 'HANKO_STAMP' | 'WITNESS_BLOCK';
  signerEmail: string;
  witnessEmail?: string;
  sealImageSha256Hex?: string;
}): { ok: true } | { ok: false; status: 400 | 403; code: string; message: string } => {
  if (input.blockType === 'WITNESS_BLOCK') {
    if (!input.witnessEmail) {
      return {
        ok: false,
        status: 400,
        code: 'WITNESS_EMAIL_REQUIRED',
        message: 'Witness blocks require a valid witnessEmail address',
      };
    }

    if (input.witnessEmail.trim().toLowerCase() === input.signerEmail.trim().toLowerCase()) {
      return {
        ok: false,
        status: 403,
        code: 'SELF_WITNESS_FORBIDDEN',
        message: 'A signer cannot act as their own witness on a witness block',
      };
    }
  }

  if ((input.blockType === 'CORPORATE_ESEAL' || input.blockType === 'HANKO_STAMP') && !input.sealImageSha256Hex) {
    return {
      ok: false,
      status: 400,
      code: 'SEAL_IMAGE_HASH_REQUIRED',
      message: 'Corporate e-seals and hanko stamps require a lowercase 64-char SHA-256 sealImageSha256Hex digest',
    };
  }

  return { ok: true };
};

export const createF72SealHankoWitnessService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createSealBlock = async (
    principal: ProdPrincipal,
    rawInput: F72CreateInput,
    idempotencyKey: string,
  ): Promise<
    F72ServiceResult<{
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
        message: 'Digital seals, hanko & witness service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for digital seals, hanko & witness blocks',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const policy = validateSealAndWitnessBlock(rawInput);
    if (!policy.ok) {
      return {
        ok: false,
        status: policy.status,
        code: policy.code,
        message: policy.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const initialStatus = rawInput.blockType === 'WITNESS_BLOCK' ? 'WITNESS_VERIFIED' : 'SEAL_ATTESTED';
    const requestHash = computePayloadHash(rawInput);
    const sealAttestationDigestHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.envelopeId}:${rawInput.blockType}:${rawInput.signerEmail}:${rawInput.sealImageSha256Hex ?? rawInput.witnessEmail ?? ''}:${rawInput.legalEntityName}`,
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
      type: F72_EVENT_TYPE,
      source: '/api/v2/documenso/digital-seals-hanko-witness',
      subject: rawInput.envelopeId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        envelopeId: rawInput.envelopeId,
        blockType: rawInput.blockType,
        legalEntityName: rawInput.legalEntityName,
        sealAttestationDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F72PayloadState = {
      envelopeId: rawInput.envelopeId,
      blockType: rawInput.blockType,
      signerEmail: rawInput.signerEmail,
      witnessEmail: rawInput.witnessEmail,
      sealImageSha256Hex: rawInput.sealImageSha256Hex,
      legalEntityName: rawInput.legalEntityName,
      sealAttestationDigestHex,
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
          message: 'Idempotency-Key was already used with a different seal or witness block payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F72PayloadState>;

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

  const getSealBlock = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F72ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Seal or witness block not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F72PayloadState>;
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

  const listSealBlocks = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F72ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateSealBlock = async (
    principal: ProdPrincipal,
    id: string,
    input: F72UpdateInput,
  ): Promise<
    F72ServiceResult<{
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
        message: 'Seal or witness block not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F72PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F72_EVENT_TYPE,
      source: '/api/v2/documenso/digital-seals-hanko-witness',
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

    const nextPayload: F72PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the seal or witness block and retry'
            : 'Seal or witness block not found',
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

  const deleteSealBlock = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F72ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Seal or witness block not found or already deleted',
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

  const formatSseForSealBlock = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F72ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getSealBlock(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F72PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F72_EVENT_TYPE,
        source: '/api/v2/documenso/digital-seals-hanko-witness',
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
    createSealBlock,
    getSealBlock,
    listSealBlocks,
    updateSealBlock,
    deleteSealBlock,
    formatSseForSealBlock,
  };
};
