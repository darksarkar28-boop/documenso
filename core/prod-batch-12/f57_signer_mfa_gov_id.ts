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

export const F57_FEATURE_CODE = 'R33-F57';
export const F57_EVENT_TYPE = 'com.signet.r33.biometric_passkey_gov_id_signer_mfa.v1';

export const f57CreateSchema = z.object({
  envelopeId: z.string().min(2).max(128),
  signerEmail: z.string().email(),
  method: z.enum(['WEBAUTHN_PASSKEY', 'SMS_OTP', 'EMAIL_OTP', 'GOV_ID_AADHAAR', 'GOV_ID_EID', 'GOV_ID_PASSPORT']),
  assuranceLevel: z.enum(['IAL1_AAL1', 'IAL2_AAL2', 'IAL3_AAL3']),
  livenessScore: z.number().min(0).max(1).default(0.98),
  challengeResponseVerified: z.boolean(),
  verificationLatencyMs: z.number().min(0).default(420),
});

export const f57UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['VERIFIED', 'CHALLENGE_FAILED', 'REVOKED', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F57CreateInput = z.infer<typeof f57CreateSchema>;
export type F57UpdateInput = z.infer<typeof f57UpdateSchema>;

export type F57PayloadState = {
  envelopeId: string;
  signerEmail: string;
  method: F57CreateInput['method'];
  assuranceLevel: F57CreateInput['assuranceLevel'];
  livenessScore: number;
  challengeResponseVerified: boolean;
  verificationLatencyMs: number;
  withinSla: boolean;
  attestationDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F57ServiceResult<TData> =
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

export const evaluateSignerMfaAssurance = (input: {
  method: F57CreateInput['method'];
  livenessScore: number;
  challengeResponseVerified: boolean;
  verificationLatencyMs: number;
}):
  | { ok: true; withinSla: boolean }
  | { ok: false; code: 'MFA_CHALLENGE_FAILED' | 'BIOMETRIC_LIVENESS_TOO_LOW'; message: string } => {
  if (!input.challengeResponseVerified) {
    return {
      ok: false,
      code: 'MFA_CHALLENGE_FAILED',
      message: 'Signer MFA challenge response was not verified',
    };
  }

  if (input.method.startsWith('GOV_ID_') && input.livenessScore < 0.85) {
    return {
      ok: false,
      code: 'BIOMETRIC_LIVENESS_TOO_LOW',
      message: 'Government ID biometric liveness score must be at least 0.85',
    };
  }

  return {
    ok: true,
    withinSla: input.verificationLatencyMs < 1500,
  };
};

export const createF57SignerMfaService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createMfaVerification = async (
    principal: ProdPrincipal,
    rawInput: F57CreateInput,
    idempotencyKey: string,
  ): Promise<
    F57ServiceResult<{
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
        message: 'Signer MFA verification service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for signer MFA verification',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const evaluation = evaluateSignerMfaAssurance({
      method: rawInput.method,
      livenessScore: rawInput.livenessScore,
      challengeResponseVerified: rawInput.challengeResponseVerified,
      verificationLatencyMs: rawInput.verificationLatencyMs,
    });
    if (!evaluation.ok) {
      return {
        ok: false,
        status: 403,
        code: evaluation.code,
        message: evaluation.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const requestHash = computePayloadHash({
      envelopeId: rawInput.envelopeId,
      signerEmail: rawInput.signerEmail,
      method: rawInput.method,
      assuranceLevel: rawInput.assuranceLevel,
      livenessScore: rawInput.livenessScore,
      challengeResponseVerified: rawInput.challengeResponseVerified,
      verificationLatencyMs: rawInput.verificationLatencyMs,
    });

    const attestationDigestHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.envelopeId}:${rawInput.signerEmail}:${rawInput.method}:${rawInput.assuranceLevel}:${rawInput.livenessScore}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'VERIFIED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F57_EVENT_TYPE,
      source: '/api/v2/documenso/signer-mfa-gov-id',
      subject: rawInput.envelopeId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        envelopeId: rawInput.envelopeId,
        signerEmail: rawInput.signerEmail,
        method: rawInput.method,
        assuranceLevel: rawInput.assuranceLevel,
        withinSla: evaluation.withinSla,
        attestationDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F57PayloadState = {
      envelopeId: rawInput.envelopeId,
      signerEmail: rawInput.signerEmail,
      method: rawInput.method,
      assuranceLevel: rawInput.assuranceLevel,
      livenessScore: rawInput.livenessScore,
      challengeResponseVerified: rawInput.challengeResponseVerified,
      verificationLatencyMs: rawInput.verificationLatencyMs,
      withinSla: evaluation.withinSla,
      attestationDigestHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'VERIFIED',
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
          message: 'Idempotency-Key was already used with a different signer MFA payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F57PayloadState>;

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

  const getMfaVerification = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F57ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Signer MFA verification not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F57PayloadState>;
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

  const listMfaVerifications = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F57ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateMfaVerification = async (
    principal: ProdPrincipal,
    id: string,
    input: F57UpdateInput,
  ): Promise<
    F57ServiceResult<{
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
        message: 'Signer MFA verification not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F57PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F57_EVENT_TYPE,
      source: '/api/v2/documenso/signer-mfa-gov-id',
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

    const nextPayload: F57PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the signer MFA verification and retry'
            : 'Signer MFA verification not found',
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

  const deleteMfaVerification = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F57ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Signer MFA verification not found or already deleted',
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

  const formatSseForMfaVerification = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F57ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getMfaVerification(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F57PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F57_EVENT_TYPE,
        source: '/api/v2/documenso/signer-mfa-gov-id',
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
    createMfaVerification,
    getMfaVerification,
    listMfaVerifications,
    updateMfaVerification,
    deleteMfaVerification,
    formatSseForMfaVerification,
  };
};
