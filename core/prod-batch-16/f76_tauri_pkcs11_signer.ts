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

export const F76_FEATURE_CODE = 'R33-F76';
export const F76_EVENT_TYPE = 'com.signet.r33.tauri_desktop_signer_pro_pkcs11_usb.v1';

export const f76CreateSchema = z.object({
  desktopClientVersion: z.string().min(3).max(32),
  pkcs11SlotLabel: z.string().min(2).max(64),
  hardwareTokenType: z.enum(['YUBIKEY_PIV', 'SAFENET_ETOKEN', 'FEITIAN_EPASS', 'GEMALTO_IDPRIME']),
  keyAlgorithm: z.enum(['RSA_3072', 'RSA_4096', 'ECDSA_P256', 'ECDSA_P384']),
  pinProtectedSession: z.boolean(),
  certificateSha256Hex: z.string().regex(/^[a-f0-9]{64}$/),
  documentDigestSha256Hex: z.string().regex(/^[a-f0-9]{64}$/),
});

export const f76UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['TOKEN_VERIFIED', 'SIGNING_COMPLETE', 'TOKEN_REMOVED', 'REVOKED', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F76CreateInput = z.infer<typeof f76CreateSchema>;
export type F76UpdateInput = z.infer<typeof f76UpdateSchema>;

export type F76PayloadState = {
  desktopClientVersion: string;
  pkcs11SlotLabel: string;
  hardwareTokenType: 'YUBIKEY_PIV' | 'SAFENET_ETOKEN' | 'FEITIAN_EPASS' | 'GEMALTO_IDPRIME';
  keyAlgorithm: 'RSA_3072' | 'RSA_4096' | 'ECDSA_P256' | 'ECDSA_P384';
  pinProtectedSession: boolean;
  certificateSha256Hex: string;
  documentDigestSha256Hex: string;
  hardwareAttestationDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F76ServiceResult<TData> =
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

export const validatePkcs11HardwareSession = (input: {
  pinProtectedSession: boolean;
}): { ok: true } | { ok: false; status: 403; code: 'PIN_PROTECTION_REQUIRED'; message: string } => {
  if (!input.pinProtectedSession) {
    return {
      ok: false,
      status: 403,
      code: 'PIN_PROTECTION_REQUIRED',
      message: 'PKCS#11 USB hardware signing requires a PIN-protected session',
    };
  }

  return { ok: true };
};

export const createF76TauriPkcs11Service = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createPkcs11Session = async (
    principal: ProdPrincipal,
    rawInput: F76CreateInput,
    idempotencyKey: string,
  ): Promise<
    F76ServiceResult<{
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
        message: 'Tauri PKCS#11 desktop signer service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for Tauri PKCS#11 desktop signer',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const validation = validatePkcs11HardwareSession({
      pinProtectedSession: rawInput.pinProtectedSession,
    });
    if (!validation.ok) {
      return {
        ok: false,
        status: validation.status,
        code: validation.code,
        message: validation.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const requestHash = computePayloadHash(rawInput);
    const hardwareAttestationDigestHex = hmacSha256Hex(
      [
        principal.tenantId,
        rawInput.desktopClientVersion,
        rawInput.pkcs11SlotLabel,
        rawInput.hardwareTokenType,
        rawInput.keyAlgorithm,
        rawInput.certificateSha256Hex,
        rawInput.documentDigestSha256Hex,
      ].join(':'),
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'TOKEN_VERIFIED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F76_EVENT_TYPE,
      source: '/api/v2/documenso/tauri-pkcs11-signer',
      subject: rawInput.pkcs11SlotLabel,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        desktopClientVersion: rawInput.desktopClientVersion,
        pkcs11SlotLabel: rawInput.pkcs11SlotLabel,
        hardwareTokenType: rawInput.hardwareTokenType,
        keyAlgorithm: rawInput.keyAlgorithm,
        pinProtectedSession: rawInput.pinProtectedSession,
        hardwareAttestationDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F76PayloadState = {
      desktopClientVersion: rawInput.desktopClientVersion,
      pkcs11SlotLabel: rawInput.pkcs11SlotLabel,
      hardwareTokenType: rawInput.hardwareTokenType,
      keyAlgorithm: rawInput.keyAlgorithm,
      pinProtectedSession: rawInput.pinProtectedSession,
      certificateSha256Hex: rawInput.certificateSha256Hex,
      documentDigestSha256Hex: rawInput.documentDigestSha256Hex,
      hardwareAttestationDigestHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'TOKEN_VERIFIED',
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
          message: 'Idempotency-Key was already used with a different PKCS#11 session payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F76PayloadState>;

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

  const getPkcs11Session = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F76ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Tauri PKCS#11 signing session not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F76PayloadState>;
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

  const listPkcs11Sessions = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F76ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updatePkcs11Session = async (
    principal: ProdPrincipal,
    id: string,
    input: F76UpdateInput,
  ): Promise<
    F76ServiceResult<{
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
        message: 'Tauri PKCS#11 signing session not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F76PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F76_EVENT_TYPE,
      source: '/api/v2/documenso/tauri-pkcs11-signer',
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

    const nextPayload: F76PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the PKCS#11 session and retry'
            : 'Tauri PKCS#11 signing session not found',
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

  const deletePkcs11Session = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F76ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Tauri PKCS#11 signing session not found or already deleted',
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

  const formatSseForPkcs11Session = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F76ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getPkcs11Session(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F76PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F76_EVENT_TYPE,
        source: '/api/v2/documenso/tauri-pkcs11-signer',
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
    createPkcs11Session,
    getPkcs11Session,
    listPkcs11Sessions,
    updatePkcs11Session,
    deletePkcs11Session,
    formatSseForPkcs11Session,
  };
};
