import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import type { ProdPrincipal } from '../prod-foundation/prod_auth_guard';
import type { FeatureStateRepository, FeatureStateRow } from './prisma_repositories';
import {
  type AuditTransition,
  appendAuditTransition,
  type CloudEventEnvelope,
  canonicalJson,
  computePayloadHash,
  createCloudEvent,
  createTenantResilienceController,
  encryptAes256Gcm,
  formatCloudEventSse,
  hmacSha256Hex,
  measureServerLatencyMs,
  sha256Hex,
  verifyAuditChain,
} from './shared_primitives';

export const F02_FEATURE_CODE = 'R33-F02';
export const F02_CLOUD_EVENT_TYPE = 'com.signet.r33.byo_hsm_rfc_3161_cryptographic_sealing.v1';
export const F02_CLOUD_EVENT_SOURCE = '/documenso/byo-hsm';
export const F02_MAX_STREAMING_CHUNKS = 64;
export const F02_RFC3161_POLICY_OID = '1.3.6.1.4.1.59204.33.2.1';

export const f02CreateSchema = z.object({
  documentId: z.string().min(1).max(128),
  hsmProvider: z.enum(['aws_cloudhsm', 'azure_key_vault', 'gcp_cloud_hsm', 'pkcs11_onprem']),
  keyReference: z.string().min(1).max(256),
  keyWrapAlgorithm: z.enum(['AES-256-GCM', 'RSA-OAEP-256']).default('AES-256-GCM'),
  digestAlgorithm: z.enum(['sha256', 'sha512']).default('sha256'),
  documentChunks: z.array(z.string().min(1).max(65_536)).min(1).max(F02_MAX_STREAMING_CHUNKS),
  tsaEndpoint: z.string().url().max(512).default('https://tsa.signet.internal/rfc3161'),
  keyMaterialFingerprint: z.string().min(8).max(512).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const f02UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['SEALED', 'VERIFIED', 'KEY_ROTATED', 'REVOKED']).optional(),
  hsmProvider: z.enum(['aws_cloudhsm', 'azure_key_vault', 'gcp_cloud_hsm', 'pkcs11_onprem']).optional(),
  keyReference: z.string().min(1).max(256).optional(),
  tsaEndpoint: z.string().url().max(512).optional(),
  reason: z.string().min(1).max(512).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type F02CreateInput = z.infer<typeof f02CreateSchema>;
export type F02UpdateInput = z.infer<typeof f02UpdateSchema>;

export type StreamingDigestResult = {
  algorithm: 'sha256' | 'sha512';
  digestHex: string;
  cacheKey: string;
  chunkCount: number;
  totalBytes: number;
};

export type WrappedKeyEnvelope = {
  ivHex: string;
  authTagHex: string;
  ciphertextHex: string;
};

export type Rfc3161SealTokenInput = {
  tenantId: string;
  documentId: string;
  documentDigestHex: string;
  digestAlgorithm: 'sha256' | 'sha512';
  hsmProvider: string;
  keyReference: string;
  keyWrapAlgorithm: 'AES-256-GCM' | 'RSA-OAEP-256';
  tsaEndpoint: string;
  keyMaterialFingerprint?: string;
  issuedAt?: string;
};

export type Rfc3161SealToken = {
  version: 'rfc3161-v1';
  serialNumber: string;
  policyOid: string;
  issuedAt: string;
  tsaEndpoint: string;
  digestAlgorithm: 'sha256' | 'sha512';
  messageImprintHex: string;
  hsmProvider: string;
  keyReference: string;
  keyWrapAlgorithm: 'AES-256-GCM' | 'RSA-OAEP-256';
  wrappedKeyEnvelope: WrappedKeyEnvelope;
  tokenMacHex: string;
};

export type F02SealPayload = {
  featureCode: typeof F02_FEATURE_CODE;
  documentId: string;
  digest: StreamingDigestResult;
  sealToken: Rfc3161SealToken;
  metadata: Record<string, unknown>;
  auditChain: AuditTransition[];
};

export type F02ByoHsmServiceDeps = {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
};

export type F02ServiceError = {
  ok: false;
  status: 400 | 404 | 409 | 429 | 500 | 503;
  code:
    | 'INVALID_IDEMPOTENCY_KEY'
    | 'MISCONFIGURED_SECRET'
    | 'RATE_LIMITED'
    | 'TENANT_CIRCUIT_OPEN'
    | 'IDEMPOTENCY_CONFLICT'
    | 'SEAL_NOT_FOUND'
    | 'VERSION_CONFLICT'
    | 'AUDIT_CHAIN_CORRUPTED'
    | 'PERSISTENCE_ERROR';
  message: string;
  existingId?: string;
  latencyMs: number;
};

export type F02CreateSealResult =
  | {
      ok: true;
      status: 200 | 201;
      replayed: boolean;
      record: FeatureStateRow;
      cloudEvent: CloudEventEnvelope<Record<string, unknown>>;
      sseFrame: string;
      rateLimitRemaining: number;
      latencyMs: number;
    }
  | F02ServiceError;

export type F02GetSealResult =
  | {
      ok: true;
      status: 200;
      record: FeatureStateRow;
      auditValid: boolean;
      cloudEvent: CloudEventEnvelope<Record<string, unknown>>;
      sseFrame: string;
      latencyMs: number;
    }
  | F02ServiceError;

export type F02ListSealsResult = {
  ok: true;
  status: 200;
  records: FeatureStateRow[];
  count: number;
  latencyMs: number;
};

export type F02UpdateSealResult =
  | {
      ok: true;
      status: 200;
      record: FeatureStateRow;
      cloudEvent: CloudEventEnvelope<Record<string, unknown>>;
      sseFrame: string;
      rateLimitRemaining: number;
      latencyMs: number;
    }
  | F02ServiceError;

export type F02DeleteSealResult =
  | {
      ok: true;
      status: 200;
      deleted: true;
      id: string;
      ledgerPreserved: true;
      cloudEvent: CloudEventEnvelope<Record<string, unknown>>;
      sseFrame: string;
      latencyMs: number;
    }
  | F02ServiceError;

export const computeStreamingDocumentDigest = (
  chunks: readonly string[],
  algorithm: 'sha256' | 'sha512' = 'sha256',
): StreamingDigestResult => {
  if (chunks.length === 0 || chunks.length > F02_MAX_STREAMING_CHUNKS) {
    throw new RangeError(`Document chunk count ${chunks.length} must be between 1 and ${F02_MAX_STREAMING_CHUNKS}`);
  }

  const hash = createHash(algorithm);
  const cacheHasher = createHash('sha256');
  cacheHasher.update(`algo:${algorithm}:count:${chunks.length}`, 'utf8');

  let totalBytes = 0;

  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index] ?? '';
    const chunkByteLength = Buffer.byteLength(chunk, 'utf8');
    totalBytes += chunkByteLength;
    hash.update(chunk, 'utf8');
    cacheHasher.update(`|${index}:${chunkByteLength}:`, 'utf8');
    cacheHasher.update(chunk, 'utf8');
  }

  const digestHex = hash.digest('hex');
  cacheHasher.update(`|digest:${digestHex}`, 'utf8');
  const cacheKey = cacheHasher.digest('hex');

  return {
    algorithm,
    digestHex,
    cacheKey,
    chunkCount: chunks.length,
    totalBytes,
  };
};

export const buildRfc3161SealToken = (input: Rfc3161SealTokenInput, signingSecret: string): Rfc3161SealToken => {
  if (!signingSecret || signingSecret.trim().length < 16) {
    throw new Error('Signing secret must be provided and at least 16 characters long');
  }

  const issuedAt = input.issuedAt ?? new Date().toISOString();
  const serialNumber = sha256Hex(
    canonicalJson({
      tenantId: input.tenantId,
      documentId: input.documentId,
      documentDigestHex: input.documentDigestHex,
      keyReference: input.keyReference,
      issuedAt,
    }),
  ).slice(0, 32);

  const keyMaterialDigest = input.keyMaterialFingerprint
    ? sha256Hex(input.keyMaterialFingerprint)
    : sha256Hex(`${input.tenantId}:${input.hsmProvider}:${input.keyReference}`);

  const wrappedKeyMaterial = canonicalJson({
    tenantId: input.tenantId,
    hsmProvider: input.hsmProvider,
    keyReference: input.keyReference,
    keyWrapAlgorithm: input.keyWrapAlgorithm,
    keyMaterialDigest,
  });

  const wrappedKeyEnvelope = encryptAes256Gcm(wrappedKeyMaterial, signingSecret);

  const macPreimage = canonicalJson({
    version: 'rfc3161-v1',
    serialNumber,
    policyOid: F02_RFC3161_POLICY_OID,
    issuedAt,
    tsaEndpoint: input.tsaEndpoint,
    digestAlgorithm: input.digestAlgorithm,
    messageImprintHex: input.documentDigestHex,
    hsmProvider: input.hsmProvider,
    keyReference: input.keyReference,
    keyWrapAlgorithm: input.keyWrapAlgorithm,
    wrappedKeyEnvelope,
  });

  const tokenMacHex = hmacSha256Hex(macPreimage, signingSecret);

  return {
    version: 'rfc3161-v1',
    serialNumber,
    policyOid: F02_RFC3161_POLICY_OID,
    issuedAt,
    tsaEndpoint: input.tsaEndpoint,
    digestAlgorithm: input.digestAlgorithm,
    messageImprintHex: input.documentDigestHex,
    hsmProvider: input.hsmProvider,
    keyReference: input.keyReference,
    keyWrapAlgorithm: input.keyWrapAlgorithm,
    wrappedKeyEnvelope,
    tokenMacHex,
  };
};

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

const extractAuditChain = (payloadJson: unknown): AuditTransition[] => {
  if (!isRecord(payloadJson) || !Array.isArray(payloadJson.auditChain)) {
    return [];
  }

  return payloadJson.auditChain as AuditTransition[];
};

const extractPayloadObject = (payloadJson: unknown): Record<string, unknown> => {
  if (!isRecord(payloadJson)) {
    return {};
  }

  return payloadJson;
};

export const createF02ByoHsmService = (deps: F02ByoHsmServiceDeps) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createSeal = async (
    principal: ProdPrincipal,
    input: F02CreateInput,
    idempotencyKey: string,
  ): Promise<F02CreateSealResult> => {
    const startMark = performance.now();
    const normalizedKey = idempotencyKey.trim();

    if (normalizedKey.length === 0) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_IDEMPOTENCY_KEY',
        message: 'A non-empty idempotency key is required to create a cryptographic seal',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMITED',
        message: 'Tenant rate limit exceeded for cryptographic sealing',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    if (resilience.isTenantDegraded(principal.tenantId)) {
      return {
        ok: false,
        status: 503,
        code: 'TENANT_CIRCUIT_OPEN',
        message: 'Cryptographic sealing is temporarily unavailable while tenant circuit breaker is open',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const signingSecret = deps.getSigningSecret();
    if (!signingSecret || signingSecret.trim().length < 16) {
      return {
        ok: false,
        status: 500,
        code: 'MISCONFIGURED_SECRET',
        message: 'Server signing secret is missing or below minimum entropy length',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const digest = computeStreamingDocumentDigest(input.documentChunks, input.digestAlgorithm);
    const sealToken = buildRfc3161SealToken(
      {
        tenantId: principal.tenantId,
        documentId: input.documentId,
        documentDigestHex: digest.digestHex,
        digestAlgorithm: digest.algorithm,
        hsmProvider: input.hsmProvider,
        keyReference: input.keyReference,
        keyWrapAlgorithm: input.keyWrapAlgorithm,
        tsaEndpoint: input.tsaEndpoint,
        keyMaterialFingerprint: input.keyMaterialFingerprint,
      },
      signingSecret,
    );

    const requestHash = computePayloadHash({
      documentId: input.documentId,
      hsmProvider: input.hsmProvider,
      keyReference: input.keyReference,
      keyWrapAlgorithm: input.keyWrapAlgorithm,
      digestAlgorithm: digest.algorithm,
      documentDigestHex: digest.digestHex,
      tsaEndpoint: input.tsaEndpoint,
      metadata: input.metadata ?? {},
    });

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'SEALED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAudit = auditChain[auditChain.length - 1];
    const auditChecksum = latestAudit ? latestAudit.auditChecksum : requestHash;

    const payloadJson: F02SealPayload = {
      featureCode: F02_FEATURE_CODE,
      documentId: input.documentId,
      digest,
      sealToken,
      metadata: input.metadata ?? {},
      auditChain,
    };

    try {
      const outcome = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey: normalizedKey,
        requestHash,
        status: 'SEALED',
        payloadJson,
        auditChecksum,
        unitsConsumed: Math.max(1, digest.chunkCount),
      });

      resilience.recordTenantSuccess(principal.tenantId);

      if (outcome.outcome === 'CONFLICT') {
        return {
          ok: false,
          status: 409,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'Idempotency key was already used with a different cryptographic sealing payload',
          existingId: outcome.existingRecord.id,
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const replayed = outcome.outcome === 'REPLAYED';
      const status = replayed ? 200 : 201;
      const cloudEvent = createCloudEvent({
        type: F02_CLOUD_EVENT_TYPE,
        source: F02_CLOUD_EVENT_SOURCE,
        subject: outcome.record.id,
        data: {
          tenantId: principal.tenantId,
          sealId: outcome.record.id,
          documentId: input.documentId,
          status: outcome.record.status,
          version: outcome.record.version,
          replayed,
          digestAlgorithm: digest.algorithm,
          digestHex: digest.digestHex,
          cacheKey: digest.cacheKey,
          serialNumber: sealToken.serialNumber,
          auditChecksum: outcome.record.audit_checksum,
        },
      });
      const sseFrame = formatCloudEventSse(cloudEvent);

      return {
        ok: true,
        status,
        replayed,
        record: outcome.record,
        cloudEvent,
        sseFrame,
        rateLimitRemaining: rate.remaining,
        latencyMs: measureServerLatencyMs(startMark),
      };
    } catch {
      resilience.recordTenantFailure(principal.tenantId);
      return {
        ok: false,
        status: 500,
        code: 'PERSISTENCE_ERROR',
        message: 'Failed to persist cryptographic seal record',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }
  };

  const getSeal = async (principal: ProdPrincipal, id: string): Promise<F02GetSealResult> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'SEAL_NOT_FOUND',
        message: `Cryptographic seal "${id}" was not found for tenant scope`,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const auditChain = extractAuditChain(record.payload_json);
    const auditVerification = verifyAuditChain(auditChain);
    const payloadObj = extractPayloadObject(record.payload_json);

    const cloudEvent = createCloudEvent({
      type: F02_CLOUD_EVENT_TYPE,
      source: F02_CLOUD_EVENT_SOURCE,
      subject: record.id,
      data: {
        tenantId: principal.tenantId,
        sealId: record.id,
        documentId: typeof payloadObj.documentId === 'string' ? payloadObj.documentId : null,
        status: record.status,
        version: record.version,
        auditValid: auditVerification.valid,
        auditChecksum: record.audit_checksum,
      },
    });
    const sseFrame = formatCloudEventSse(cloudEvent);

    return {
      ok: true,
      status: 200,
      record,
      auditValid: auditVerification.valid,
      cloudEvent,
      sseFrame,
      latencyMs: measureServerLatencyMs(startMark),
    };
  };

  const listSeals = async (principal: ProdPrincipal, limit = 50): Promise<F02ListSealsResult> => {
    const startMark = performance.now();
    const records = await deps.repository.listByTenant(principal.tenantId, limit);

    return {
      ok: true,
      status: 200,
      records,
      count: records.length,
      latencyMs: measureServerLatencyMs(startMark),
    };
  };

  const updateSeal = async (
    principal: ProdPrincipal,
    id: string,
    input: F02UpdateInput,
  ): Promise<F02UpdateSealResult> => {
    const startMark = performance.now();

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMITED',
        message: 'Tenant rate limit exceeded for cryptographic seal update',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    if (resilience.isTenantDegraded(principal.tenantId)) {
      return {
        ok: false,
        status: 503,
        code: 'TENANT_CIRCUIT_OPEN',
        message: 'Cryptographic seal updates are temporarily unavailable while tenant circuit breaker is open',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const existing = await deps.repository.findByIdForTenant(principal.tenantId, id);
    if (!existing) {
      return {
        ok: false,
        status: 404,
        code: 'SEAL_NOT_FOUND',
        message: `Cryptographic seal "${id}" was not found for tenant scope`,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const existingPayload = extractPayloadObject(existing.payload_json);
    const existingAuditChain = extractAuditChain(existing.payload_json);
    const verification = verifyAuditChain(existingAuditChain);

    if (!verification.valid) {
      return {
        ok: false,
        status: 409,
        code: 'AUDIT_CHAIN_CORRUPTED',
        message: `Stored audit chain failed integrity check at sequence ${verification.brokenAtSequence ?? 0}`,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const nextStatus = input.status ?? existing.status;
    const existingMetadata = isRecord(existingPayload.metadata) ? existingPayload.metadata : {};
    const nextMetadata: Record<string, unknown> = {
      ...existingMetadata,
      ...(input.metadata ?? {}),
    };

    if (input.reason) {
      nextMetadata.lastUpdateReason = input.reason;
    }

    let nextSealToken = existingPayload.sealToken;
    const existingTokenObj = isRecord(existingPayload.sealToken) ? existingPayload.sealToken : null;
    const existingDigestObj = isRecord(existingPayload.digest) ? existingPayload.digest : null;
    const shouldRotateToken = Boolean(input.hsmProvider || input.keyReference || input.tsaEndpoint);

    if (shouldRotateToken && existingTokenObj && existingDigestObj) {
      const signingSecret = deps.getSigningSecret();
      if (!signingSecret || signingSecret.trim().length < 16) {
        return {
          ok: false,
          status: 500,
          code: 'MISCONFIGURED_SECRET',
          message: 'Server signing secret is missing or below minimum entropy length',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const currentDigestAlgo = existingDigestObj.algorithm === 'sha512' ? 'sha512' : 'sha256';
      const currentWrapAlgo = existingTokenObj.keyWrapAlgorithm === 'RSA-OAEP-256' ? 'RSA-OAEP-256' : 'AES-256-GCM';

      nextSealToken = buildRfc3161SealToken(
        {
          tenantId: principal.tenantId,
          documentId: typeof existingPayload.documentId === 'string' ? existingPayload.documentId : id,
          documentDigestHex:
            typeof existingDigestObj.digestHex === 'string' ? existingDigestObj.digestHex : existing.request_hash,
          digestAlgorithm: currentDigestAlgo,
          hsmProvider:
            input.hsmProvider ??
            (typeof existingTokenObj.hsmProvider === 'string' ? existingTokenObj.hsmProvider : 'aws_cloudhsm'),
          keyReference:
            input.keyReference ??
            (typeof existingTokenObj.keyReference === 'string' ? existingTokenObj.keyReference : 'default-key'),
          keyWrapAlgorithm: currentWrapAlgo,
          tsaEndpoint:
            input.tsaEndpoint ??
            (typeof existingTokenObj.tsaEndpoint === 'string'
              ? existingTokenObj.tsaEndpoint
              : 'https://tsa.signet.internal/rfc3161'),
        },
        signingSecret,
      );
    }

    const transitionHash = computePayloadHash({
      id,
      expectedVersion: input.expectedVersion,
      status: nextStatus,
      hsmProvider: input.hsmProvider ?? null,
      keyReference: input.keyReference ?? null,
      tsaEndpoint: input.tsaEndpoint ?? null,
      reason: input.reason ?? null,
      metadata: nextMetadata,
    });

    const nextAuditChain = appendAuditTransition(existingAuditChain, {
      fromStatus: existing.status,
      toStatus: nextStatus,
      actorId: principal.actorId,
      payloadHash: transitionHash,
    });
    const latestAudit = nextAuditChain[nextAuditChain.length - 1];
    const nextAuditChecksum = latestAudit ? latestAudit.auditChecksum : transitionHash;

    const nextPayloadJson: Record<string, unknown> = {
      ...existingPayload,
      sealToken: nextSealToken,
      metadata: nextMetadata,
      auditChain: nextAuditChain,
    };

    try {
      const updated = await deps.repository.updateWithOptimisticLock({
        tenantId: principal.tenantId,
        id,
        expectedVersion: input.expectedVersion,
        status: nextStatus,
        payloadJson: nextPayloadJson,
        auditChecksum: nextAuditChecksum,
      });

      resilience.recordTenantSuccess(principal.tenantId);

      if (!updated.ok) {
        if (updated.reason === 'NOT_FOUND') {
          return {
            ok: false,
            status: 404,
            code: 'SEAL_NOT_FOUND',
            message: `Cryptographic seal "${id}" was not found for tenant scope`,
            latencyMs: measureServerLatencyMs(startMark),
          };
        }

        return {
          ok: false,
          status: 409,
          code: 'VERSION_CONFLICT',
          message: `Optimistic lock conflict: expected version ${input.expectedVersion} does not match current record`,
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const cloudEvent = createCloudEvent({
        type: F02_CLOUD_EVENT_TYPE,
        source: F02_CLOUD_EVENT_SOURCE,
        subject: updated.record.id,
        data: {
          tenantId: principal.tenantId,
          sealId: updated.record.id,
          status: updated.record.status,
          version: updated.record.version,
          auditChecksum: updated.record.audit_checksum,
          auditChainLength: nextAuditChain.length,
        },
      });
      const sseFrame = formatCloudEventSse(cloudEvent);

      return {
        ok: true,
        status: 200,
        record: updated.record,
        cloudEvent,
        sseFrame,
        rateLimitRemaining: rate.remaining,
        latencyMs: measureServerLatencyMs(startMark),
      };
    } catch {
      resilience.recordTenantFailure(principal.tenantId);
      return {
        ok: false,
        status: 500,
        code: 'PERSISTENCE_ERROR',
        message: 'Failed to update cryptographic seal record',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }
  };

  const deleteSeal = async (principal: ProdPrincipal, id: string): Promise<F02DeleteSealResult> => {
    const startMark = performance.now();
    const res = await deps.repository.softDeletePreservingLedger({
      tenantId: principal.tenantId,
      id,
    });

    if (!res.deleted) {
      return {
        ok: false,
        status: 404,
        code: 'SEAL_NOT_FOUND',
        message: `Cryptographic seal "${id}" was not found for tenant scope`,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const cloudEvent = createCloudEvent({
      type: F02_CLOUD_EVENT_TYPE,
      source: F02_CLOUD_EVENT_SOURCE,
      subject: id,
      data: {
        tenantId: principal.tenantId,
        sealId: id,
        status: 'DELETED',
        ledgerPreserved: true,
      },
    });
    const sseFrame = formatCloudEventSse(cloudEvent);

    return {
      ok: true,
      status: 200,
      deleted: true,
      id,
      ledgerPreserved: true,
      cloudEvent,
      sseFrame,
      latencyMs: measureServerLatencyMs(startMark),
    };
  };

  return {
    createSeal,
    getSeal,
    listSeals,
    updateSeal,
    deleteSeal,
  };
};

export type F02ByoHsmService = ReturnType<typeof createF02ByoHsmService>;
