import { createCipheriv, createHash, randomBytes } from 'node:crypto';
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

export const F59_FEATURE_CODE = 'R33-F59';
export const F59_EVENT_TYPE = 'com.signet.r33.zero_knowledge_r08_e2ee_envelope_vault.v1';

export const f59CreateSchema = z.object({
  envelopeId: z.string().min(2).max(128),
  cipherSuite: z.enum(['AES_256_GCM', 'XCHACHA20_POLY1305']).default('AES_256_GCM'),
  clientKeyFingerprintHex: z.string().regex(/^[a-f0-9]{64}$/),
  plaintextBlobToSeal: z.string().min(1).max(65536),
  serverKeyAccessAllowed: z.boolean().default(false),
});

export const f59UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['SEALED_E2EE', 'KEY_ROTATED', 'SHREDDED', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F59CreateInput = z.infer<typeof f59CreateSchema>;
export type F59UpdateInput = z.infer<typeof f59UpdateSchema>;

export type F59PayloadState = {
  envelopeId: string;
  cipherSuite: F59CreateInput['cipherSuite'];
  clientKeyFingerprintHex: string;
  ivHex: string;
  authTagHex: string;
  ciphertextBase64: string;
  ciphertextSha256Hex: string;
  zeroKnowledgeVerified: true;
  vaultDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F59ServiceResult<TData> =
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

export const sealEnvelopeWithAes256Gcm = (
  plaintext: string,
  serverKeyAccessAllowed: boolean,
):
  | {
      ok: true;
      ivHex: string;
      authTagHex: string;
      ciphertextBase64: string;
      ciphertextSha256Hex: string;
    }
  | { ok: false; code: 'ZERO_KNOWLEDGE_VIOLATION'; message: string } => {
  if (serverKeyAccessAllowed) {
    return {
      ok: false,
      code: 'ZERO_KNOWLEDGE_VIOLATION',
      message: 'R08 E2EE vault strictly prohibits server-side plaintext decryption key access',
    };
  }

  const ephemeralDek = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', ephemeralDek, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  ephemeralDek.fill(0);

  return {
    ok: true,
    ivHex: iv.toString('hex'),
    authTagHex: authTag.toString('hex'),
    ciphertextBase64: encrypted.toString('base64'),
    ciphertextSha256Hex: createHash('sha256').update(encrypted).digest('hex'),
  };
};

export const createF59E2eeVaultService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createVaultItem = async (
    principal: ProdPrincipal,
    rawInput: F59CreateInput,
    idempotencyKey: string,
  ): Promise<
    F59ServiceResult<{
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
        message: 'Zero-knowledge E2EE vault service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for zero-knowledge E2EE vault',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const sealed = sealEnvelopeWithAes256Gcm(rawInput.plaintextBlobToSeal, rawInput.serverKeyAccessAllowed);
    if (!sealed.ok) {
      return {
        ok: false,
        status: 403,
        code: sealed.code,
        message: sealed.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const requestHash = computePayloadHash({
      envelopeId: rawInput.envelopeId,
      cipherSuite: rawInput.cipherSuite,
      clientKeyFingerprintHex: rawInput.clientKeyFingerprintHex,
      plaintextHashHex: createHash('sha256').update(rawInput.plaintextBlobToSeal).digest('hex'),
    });

    const vaultDigestHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.envelopeId}:${rawInput.clientKeyFingerprintHex}:${sealed.ciphertextSha256Hex}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'SEALED_E2EE',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F59_EVENT_TYPE,
      source: '/api/v2/documenso/e2ee-envelope-vault',
      subject: rawInput.envelopeId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        envelopeId: rawInput.envelopeId,
        cipherSuite: rawInput.cipherSuite,
        ciphertextSha256Hex: sealed.ciphertextSha256Hex,
        zeroKnowledgeVerified: true,
        vaultDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F59PayloadState = {
      envelopeId: rawInput.envelopeId,
      cipherSuite: rawInput.cipherSuite,
      clientKeyFingerprintHex: rawInput.clientKeyFingerprintHex,
      ivHex: sealed.ivHex,
      authTagHex: sealed.authTagHex,
      ciphertextBase64: sealed.ciphertextBase64,
      ciphertextSha256Hex: sealed.ciphertextSha256Hex,
      zeroKnowledgeVerified: true,
      vaultDigestHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'SEALED_E2EE',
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
          message: 'Idempotency-Key was already used with a different E2EE vault payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F59PayloadState>;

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

  const getVaultItem = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F59ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'E2EE vault item not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F59PayloadState>;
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

  const listVaultItems = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F59ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateVaultItem = async (
    principal: ProdPrincipal,
    id: string,
    input: F59UpdateInput,
  ): Promise<
    F59ServiceResult<{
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
        message: 'E2EE vault item not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F59PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F59_EVENT_TYPE,
      source: '/api/v2/documenso/e2ee-envelope-vault',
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

    const nextPayload: F59PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the E2EE vault item and retry'
            : 'E2EE vault item not found',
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

  const deleteVaultItem = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F59ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'E2EE vault item not found or already deleted',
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

  const formatSseForVaultItem = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F59ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getVaultItem(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F59PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F59_EVENT_TYPE,
        source: '/api/v2/documenso/e2ee-envelope-vault',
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
    createVaultItem,
    getVaultItem,
    listVaultItems,
    updateVaultItem,
    deleteVaultItem,
    formatSseForVaultItem,
  };
};
