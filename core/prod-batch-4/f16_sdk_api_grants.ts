import { randomBytes, timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import type { FeatureStateRepository, FeatureStateRow } from '../prod-batch-1/prisma_repositories';
import {
  type AuditTransition,
  appendAuditTransition,
  type CloudEventEnvelope,
  canonicalJson,
  computePayloadHash,
  createCloudEvent,
  createTenantResilienceController,
  formatCloudEventSse,
  hmacSha256Hex,
  measureServerLatencyMs,
  sha256Hex,
  verifyAuditChain,
} from '../prod-batch-1/shared_primitives';
import type { ProdPrincipal } from '../prod-foundation/prod_auth_guard';
import { SDK_SCHEMA_SHA256, SDK_VERSION } from './f16_contract';

export const F16_FEATURE_CODE = 'R33-F16';
export const F16_EVENT_TYPE = 'com.signet.r33.frozen_v1_0_openapi_grpc_typed_client_sdks.v1';

export const f16CreateSchema = z.object({
  grantName: z.string().min(1).max(128),
  sdkLanguage: z.enum(['typescript', 'python', 'go', 'java']),
  apiVersion: z.literal(SDK_VERSION).default(SDK_VERSION),
  scopes: z.array(z.literal('contract:read')).length(1),
  rateLimitPerMin: z.number().int().min(10).max(10000).default(600),
  openApiSchemaSha256: z.literal(SDK_SCHEMA_SHA256).default(SDK_SCHEMA_SHA256),
  expiresInDays: z.number().int().min(1).max(365).default(90),
});

export const f16UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['ACTIVE', 'ROTATING', 'SUSPENDED', 'REVOKED']),
  scopes: z.array(z.literal('contract:read')).length(1).optional(),
  note: z.string().max(512).optional(),
});

export type F16CreateInput = z.infer<typeof f16CreateSchema>;
export type F16UpdateInput = z.infer<typeof f16UpdateSchema>;

export type F16PayloadState = {
  keyDigest?: string;
  grantName: string;
  sdkLanguage: F16CreateInput['sdkLanguage'];
  apiVersion: string;
  scopes: string[];
  rateLimitPerMin: number;
  openApiSchemaSha256: string;
  contractFingerprint: string;
  expiresInDays: number;
  expiresAt: string;
  grantSignatureHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

// Keep the credential verifier, signed evidence and idempotency state in storage.
// These fields are deliberately enumerated so a new database field is private by default.
export function publicGrant(row: FeatureStateRow) {
  const { id, tenant_id, status, version, audit_checksum, created_at, updated_at } = row;
  const {
    grantName,
    sdkLanguage,
    apiVersion,
    scopes,
    rateLimitPerMin,
    openApiSchemaSha256,
    contractFingerprint,
    expiresInDays,
    expiresAt,
    note,
  } = row.payload_json as F16PayloadState;
  return {
    id,
    tenant_id,
    status,
    version,
    audit_checksum,
    created_at,
    updated_at,
    payload_json: {
      grantName,
      sdkLanguage,
      apiVersion,
      scopes,
      rateLimitPerMin,
      openApiSchemaSha256,
      contractFingerprint,
      expiresInDays,
      expiresAt,
      note,
    },
  };
}

export function publicGrantEvent(event: CloudEventEnvelope) {
  const { specversion, id, source, type, subject, time, datacontenttype, data } = event;
  const {
    tenantId,
    actorId,
    grantName,
    sdkLanguage,
    apiVersion,
    rateLimitPerMin,
    contractFingerprint,
    expiresAt,
    status,
    fromStatus,
    toStatus,
    version,
    auditChecksum,
  } = data;
  return {
    specversion,
    id,
    source,
    type,
    subject,
    time,
    datacontenttype,
    data: {
      tenantId,
      actorId,
      grantName,
      sdkLanguage,
      apiVersion,
      rateLimitPerMin,
      contractFingerprint,
      expiresAt,
      status,
      fromStatus,
      toStatus,
      version,
      auditChecksum,
    },
  };
}

export type F16ServiceResult<TData> =
  | {
      ok: true;
      status: 200 | 201;
      data: TData;
      latencyMs: number;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409 | 422 | 429 | 503;
      code: string;
      message: string;
      latencyMs: number;
    };

export const computeFrozenContractFingerprint = (
  apiVersion: string,
  openApiSchemaSha256: string,
  scopes: readonly string[],
): string => {
  const sortedUniqueScopes = [...new Set(scopes)].sort();

  return sha256Hex(
    canonicalJson({
      apiVersion,
      openApiSchemaSha256: openApiSchemaSha256.toLowerCase(),
      scopes: sortedUniqueScopes,
    }),
  );
};

export const issueSdkCredential = () => {
  const value = `sdk_${randomBytes(32).toString('base64url')}`;
  return { value, digest: sha256Hex(value) };
};

export type DiscoveryGrant = Pick<FeatureStateRow, 'id' | 'status' | 'deleted_at' | 'payload_json'>;

export const checkSdkCredential = (record: DiscoveryGrant, key: string, scope: string, now = Date.now()) => {
  const state = record.payload_json as F16PayloadState;
  if (
    !/^sdk_[a-zA-Z0-9_-]{43}$/.test(key) ||
    state.apiVersion !== SDK_VERSION ||
    state.openApiSchemaSha256 !== SDK_SCHEMA_SHA256 ||
    !Array.isArray(state.scopes) ||
    state.contractFingerprint !== computeFrozenContractFingerprint(SDK_VERSION, SDK_SCHEMA_SHA256, state.scopes) ||
    !state.keyDigest ||
    !/^[a-f0-9]{64}$/.test(state.keyDigest) ||
    record.deleted_at ||
    record.status !== 'ACTIVE' ||
    !(Date.parse(state.expiresAt) > now) ||
    !state.scopes.includes(scope)
  ) {
    return false;
  }
  return timingSafeEqual(Buffer.from(sha256Hex(key), 'hex'), Buffer.from(state.keyDigest, 'hex'));
};

export const createF16SdkApiGrantsService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createGrant = async (
    principal: ProdPrincipal,
    rawInput: F16CreateInput,
    idempotencyKey: string,
  ): Promise<
    F16ServiceResult<{
      issuedKey?: string;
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
        message: 'SDK API grants circuit breaker is open; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for SDK API grant creation',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const initialStatus = 'ACTIVE';
    const credential = issueSdkCredential();
    const sortedUniqueScopes = [...new Set(rawInput.scopes)].sort();
    const contractFingerprint = computeFrozenContractFingerprint(
      rawInput.apiVersion,
      rawInput.openApiSchemaSha256,
      sortedUniqueScopes,
    );
    const expiresAt = new Date(Date.now() + rawInput.expiresInDays * 86_400_000).toISOString();

    const requestHash = computePayloadHash(rawInput);
    const grantSignatureHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.grantName}:${rawInput.sdkLanguage}:${contractFingerprint}:${requestHash}`,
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
      type: F16_EVENT_TYPE,
      source: '/api/v2/documenso/sdk-api-grants',
      subject: rawInput.grantName,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        grantName: rawInput.grantName,
        sdkLanguage: rawInput.sdkLanguage,
        apiVersion: rawInput.apiVersion,
        rateLimitPerMin: rawInput.rateLimitPerMin,
        contractFingerprint,
        expiresAt,
        status: initialStatus,
        grantSignatureHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F16PayloadState = {
      keyDigest: credential.digest,
      grantName: rawInput.grantName,
      sdkLanguage: rawInput.sdkLanguage,
      apiVersion: rawInput.apiVersion,
      scopes: sortedUniqueScopes,
      rateLimitPerMin: rawInput.rateLimitPerMin,
      openApiSchemaSha256: rawInput.openApiSchemaSha256,
      contractFingerprint,
      expiresInDays: rawInput.expiresInDays,
      expiresAt,
      grantSignatureHex,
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
          message: 'Idempotency-Key was already used with a different SDK API grant payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F16PayloadState>;

      return {
        ok: true,
        status: persisted.outcome === 'CREATED' ? 201 : 200,
        data: {
          ...(persisted.outcome === 'CREATED' ? { issuedKey: credential.value } : {}),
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

  const getGrant = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F16ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'SDK API grant not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F16PayloadState>;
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

  const listGrants = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F16ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateGrant = async (
    principal: ProdPrincipal,
    id: string,
    input: F16UpdateInput,
  ): Promise<
    F16ServiceResult<{
      issuedKey?: string;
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
        message: 'SDK API grant not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F16PayloadState;
    if (existing.status === 'REVOKED') {
      return {
        ok: false,
        status: 409,
        code: 'GRANT_REVOKED',
        message: 'Revocation is permanent. Issue a new grant.',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }
    if (
      (input.status === 'ROTATING' || input.status === 'ACTIVE') &&
      ((input.status === 'ROTATING' && existing.status !== 'ACTIVE') ||
        !(Date.parse(prevPayload.expiresAt) > Date.now()) ||
        !prevPayload.keyDigest ||
        prevPayload.apiVersion !== SDK_VERSION ||
        prevPayload.openApiSchemaSha256 !== SDK_SCHEMA_SHA256)
    ) {
      return {
        ok: false,
        status: 409,
        code: 'GRANT_UNAVAILABLE',
        message: 'Rotation requires an active grant. Only unexpired grants with a current contract can be activated.',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }
    // Rotation issues the new credential in the same versioned write. It must
    // be usable immediately without a second activation request.
    const nextStatus = input.status === 'ROTATING' ? 'ACTIVE' : input.status;
    const nextScopes = input.scopes ? [...new Set(input.scopes)].sort() : prevPayload.scopes;
    const nextFingerprint = input.scopes
      ? computeFrozenContractFingerprint(prevPayload.apiVersion, prevPayload.openApiSchemaSha256, nextScopes)
      : prevPayload.contractFingerprint;

    const payloadHash = computePayloadHash(input);
    const nextSignatureHex =
      input.scopes || input.status === 'ROTATING'
        ? hmacSha256Hex(
            `${principal.tenantId}:${prevPayload.grantName}:${prevPayload.sdkLanguage}:${nextFingerprint}:${payloadHash}`,
            deps.getSigningSecret(),
          )
        : prevPayload.grantSignatureHex;

    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: nextStatus,
      actorId: principal.actorId,
      payloadHash,
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F16_EVENT_TYPE,
      source: '/api/v2/documenso/sdk-api-grants',
      subject: existing.id,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        fromStatus: existing.status,
        toStatus: nextStatus,
        version: input.expectedVersion + 1,
        contractFingerprint: nextFingerprint,
        grantSignatureHex: nextSignatureHex,
        auditChecksum: nextAuditChecksum,
      },
    });

    const rotated = input.status === 'ROTATING' ? issueSdkCredential() : undefined;
    const nextPayload: F16PayloadState = {
      ...prevPayload,
      keyDigest: input.status === 'REVOKED' ? undefined : (rotated?.digest ?? prevPayload.keyDigest),
      scopes: nextScopes,
      contractFingerprint: nextFingerprint,
      grantSignatureHex: nextSignatureHex,
      note: input.note ?? prevPayload.note,
      auditChain: nextChain,
      latestEvent: event,
    };

    const updated = await deps.repository.updateWithOptimisticLock({
      tenantId: principal.tenantId,
      id,
      expectedVersion: input.expectedVersion,
      status: nextStatus,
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
            ? 'Optimistic lock version mismatch; refresh the SDK API grant and retry'
            : 'SDK API grant not found',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    return {
      ok: true,
      status: 200,
      data: {
        issuedKey: rotated?.value,
        record: updated.record,
        event,
      },
      latencyMs: measureServerLatencyMs(startMark),
    };
  };

  const deleteGrant = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F16ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'SDK API grant not found or already deleted',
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

  const formatSseForGrant = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F16ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getGrant(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F16PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F16_EVENT_TYPE,
        source: '/api/v2/documenso/sdk-api-grants',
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
        sseFrame: formatCloudEventSse(publicGrantEvent(event)),
      },
      latencyMs: measureServerLatencyMs(startMark),
    };
  };

  return {
    createGrant,
    getGrant,
    listGrants,
    updateGrant,
    deleteGrant,
    formatSseForGrant,
  };
};
