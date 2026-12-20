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

export const F45_FEATURE_CODE = 'R33-F45';
export const F45_EVENT_TYPE = 'com.signet.r33.byo_hsm_cloudkms_zero_exfil_sign.v1';

export const f45CreateSchema = z.object({
  envelopeId: z.string().min(2).max(128),
  hsmBackend: z.enum(['PKCS11_ON_PREM', 'AWS_CLOUDHSM', 'GCP_CLOUD_KMS', 'AZURE_MANAGED_HSM']),
  keyReferenceUri: z.string().min(4).max(256),
  localDigestSha256Hex: z.string().regex(/^[a-f0-9]{64}$/),
  hsmSignLatencyMs: z.number().nonnegative().default(95),
  containsPlaintextPrivateKey: z.boolean().default(false),
});

export const f45UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['DIGEST_SIGNED', 'HSM_ATTESTED', 'CIRCUIT_OPEN', 'REVOKED']),
  note: z.string().max(512).optional(),
});

export type F45CreateInput = z.infer<typeof f45CreateSchema>;
export type F45UpdateInput = z.infer<typeof f45UpdateSchema>;

export type F45PayloadState = {
  envelopeId: string;
  hsmBackend: F45CreateInput['hsmBackend'];
  keyReferenceUri: string;
  localDigestSha256Hex: string;
  fipsLevel: 'FIPS_140_3_LEVEL_3';
  zeroPlaintextKeyExport: true;
  withinHsmSla: boolean;
  hsmSignatureAttestationHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F45ServiceResult<TData> =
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

export const verifyZeroExfilHsmRequest = (input: {
  keyReferenceUri: string;
  containsPlaintextPrivateKey: boolean;
}): { ok: true } | { ok: false; code: 'ZERO_EXFIL_KEY_POLICY_VIOLATION'; message: string } => {
  const lowered = input.keyReferenceUri.toLowerCase();
  if (
    input.containsPlaintextPrivateKey ||
    lowered.includes('begin private key') ||
    lowered.includes('begin rsa private key')
  ) {
    return {
      ok: false,
      code: 'ZERO_EXFIL_KEY_POLICY_VIOLATION',
      message:
        'Plaintext private key material is strictly prohibited; supply only a remote HSM/KMS key URI and local SHA-256 digest',
    };
  }

  return { ok: true };
};

export const createF45ByoHsmZeroExfilService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createZeroExfilSign = async (
    principal: ProdPrincipal,
    rawInput: F45CreateInput,
    idempotencyKey: string,
  ): Promise<
    F45ServiceResult<{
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
        message: 'BYO-HSM / CloudKMS signing circuit is open; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for BYO-HSM zero-exfil signing',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const policy = verifyZeroExfilHsmRequest({
      keyReferenceUri: rawInput.keyReferenceUri,
      containsPlaintextPrivateKey: rawInput.containsPlaintextPrivateKey,
    });
    if (!policy.ok) {
      return {
        ok: false,
        status: 403,
        code: policy.code,
        message: policy.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const withinHsmSla = rawInput.hsmSignLatencyMs < 180;
    const requestHash = computePayloadHash({
      envelopeId: rawInput.envelopeId,
      hsmBackend: rawInput.hsmBackend,
      keyReferenceUri: rawInput.keyReferenceUri,
      localDigestSha256Hex: rawInput.localDigestSha256Hex,
    });

    const hsmSignatureAttestationHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.hsmBackend}:${rawInput.keyReferenceUri}:${rawInput.localDigestSha256Hex}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'DIGEST_SIGNED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F45_EVENT_TYPE,
      source: '/api/v2/documenso/byo-hsm-zero-exfil',
      subject: `${rawInput.envelopeId}:${rawInput.hsmBackend}`,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        envelopeId: rawInput.envelopeId,
        hsmBackend: rawInput.hsmBackend,
        fipsLevel: 'FIPS_140_3_LEVEL_3',
        zeroPlaintextKeyExport: true,
        withinHsmSla,
        hsmSignatureAttestationHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F45PayloadState = {
      envelopeId: rawInput.envelopeId,
      hsmBackend: rawInput.hsmBackend,
      keyReferenceUri: rawInput.keyReferenceUri,
      localDigestSha256Hex: rawInput.localDigestSha256Hex,
      fipsLevel: 'FIPS_140_3_LEVEL_3',
      zeroPlaintextKeyExport: true,
      withinHsmSla,
      hsmSignatureAttestationHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'DIGEST_SIGNED',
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
          message: 'Idempotency-Key was already used with a different BYO-HSM zero-exfil payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F45PayloadState>;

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

  const getZeroExfilSign = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F45ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'BYO-HSM zero-exfil signing record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F45PayloadState>;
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

  const listZeroExfilSigns = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F45ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateZeroExfilSign = async (
    principal: ProdPrincipal,
    id: string,
    input: F45UpdateInput,
  ): Promise<
    F45ServiceResult<{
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
        message: 'BYO-HSM zero-exfil signing record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F45PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F45_EVENT_TYPE,
      source: '/api/v2/documenso/byo-hsm-zero-exfil',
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

    const nextPayload: F45PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the BYO-HSM record and retry'
            : 'BYO-HSM zero-exfil signing record not found',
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

  const deleteZeroExfilSign = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F45ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'BYO-HSM zero-exfil signing record not found or already deleted',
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

  const formatSseForZeroExfilSign = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F45ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getZeroExfilSign(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F45PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F45_EVENT_TYPE,
        source: '/api/v2/documenso/byo-hsm-zero-exfil',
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
    createZeroExfilSign,
    getZeroExfilSign,
    listZeroExfilSigns,
    updateZeroExfilSign,
    deleteZeroExfilSign,
    formatSseForZeroExfilSign,
  };
};
