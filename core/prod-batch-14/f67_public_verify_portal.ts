import { timingSafeEqual } from 'node:crypto';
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

export const F67_FEATURE_CODE = 'R33-F67';
export const F67_EVENT_TYPE = 'com.signet.r33.tamper_evident_public_verify_portal.v1';

export const f67CreateSchema = z.object({
  envelopeId: z.string().min(2).max(128),
  sealedPdfSha256Hex: z.string().regex(/^[a-f0-9]{64}$/),
  submittedPdfSha256Hex: z.string().regex(/^[a-f0-9]{64}$/),
  certificateSerialNumber: z.string().min(4).max(128),
  publicLookupCode: z.string().min(6).max(64),
});

export const f67UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['VERIFIED_INTACT', 'TAMPER_DETECTED', 'REVOKED_CERT', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F67CreateInput = z.infer<typeof f67CreateSchema>;
export type F67UpdateInput = z.infer<typeof f67UpdateSchema>;

export type F67PayloadState = {
  envelopeId: string;
  sealedPdfSha256Hex: string;
  submittedPdfSha256Hex: string;
  certificateSerialNumber: string;
  publicLookupCode: string;
  intact: boolean;
  verificationReceiptDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F67ServiceResult<TData> =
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

export const verifyDocumentDigestConstantTime = (
  sealedPdfSha256Hex: string,
  submittedPdfSha256Hex: string,
): { intact: boolean; status: 'VERIFIED_INTACT' | 'TAMPER_DETECTED' } => {
  const sealedBytes = Buffer.from(sealedPdfSha256Hex, 'hex');
  const submittedBytes = Buffer.from(submittedPdfSha256Hex, 'hex');

  if (sealedBytes.length !== submittedBytes.length) {
    return {
      intact: false,
      status: 'TAMPER_DETECTED',
    };
  }

  const intact = timingSafeEqual(sealedBytes, submittedBytes);

  return {
    intact,
    status: intact ? 'VERIFIED_INTACT' : 'TAMPER_DETECTED',
  };
};

export const createF67PublicVerifyService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createVerificationCheck = async (
    principal: ProdPrincipal,
    rawInput: F67CreateInput,
    idempotencyKey: string,
  ): Promise<
    F67ServiceResult<{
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
        message: 'Tamper-evident public verify portal is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for tamper-evident public verify portal',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const requestHash = computePayloadHash(rawInput);
    const verificationOutcome = verifyDocumentDigestConstantTime(
      rawInput.sealedPdfSha256Hex,
      rawInput.submittedPdfSha256Hex,
    );
    const receiptPayload = [
      principal.tenantId,
      rawInput.envelopeId,
      rawInput.certificateSerialNumber,
      rawInput.publicLookupCode,
      rawInput.sealedPdfSha256Hex,
      rawInput.submittedPdfSha256Hex,
      verificationOutcome.status,
    ].join(':');
    const verificationReceiptDigestHex = hmacSha256Hex(receiptPayload, deps.getSigningSecret());

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: verificationOutcome.status,
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F67_EVENT_TYPE,
      source: '/api/v2/documenso/public-verify-portal',
      subject: rawInput.envelopeId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        envelopeId: rawInput.envelopeId,
        certificateSerialNumber: rawInput.certificateSerialNumber,
        publicLookupCode: rawInput.publicLookupCode,
        intact: verificationOutcome.intact,
        status: verificationOutcome.status,
        verificationReceiptDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F67PayloadState = {
      envelopeId: rawInput.envelopeId,
      sealedPdfSha256Hex: rawInput.sealedPdfSha256Hex,
      submittedPdfSha256Hex: rawInput.submittedPdfSha256Hex,
      certificateSerialNumber: rawInput.certificateSerialNumber,
      publicLookupCode: rawInput.publicLookupCode,
      intact: verificationOutcome.intact,
      verificationReceiptDigestHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: verificationOutcome.status,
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
          message: 'Idempotency-Key was already used with a different verification check payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F67PayloadState>;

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

  const getVerificationCheck = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F67ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Public verification check not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F67PayloadState>;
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

  const listVerificationChecks = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F67ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateVerificationCheck = async (
    principal: ProdPrincipal,
    id: string,
    input: F67UpdateInput,
  ): Promise<
    F67ServiceResult<{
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
        message: 'Public verification check not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F67PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F67_EVENT_TYPE,
      source: '/api/v2/documenso/public-verify-portal',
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

    const nextPayload: F67PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the verification check and retry'
            : 'Public verification check not found',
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

  const deleteVerificationCheck = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F67ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Public verification check not found or already deleted',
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

  const formatSseForVerificationCheck = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F67ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getVerificationCheck(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F67PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F67_EVENT_TYPE,
        source: '/api/v2/documenso/public-verify-portal',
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
    createVerificationCheck,
    getVerificationCheck,
    listVerificationChecks,
    updateVerificationCheck,
    deleteVerificationCheck,
    formatSseForVerificationCheck,
  };
};
