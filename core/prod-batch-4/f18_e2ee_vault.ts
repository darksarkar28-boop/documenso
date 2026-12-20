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
  encryptAes256Gcm,
  formatCloudEventSse,
  hmacSha256Hex,
  measureServerLatencyMs,
  sha256Hex,
  verifyAuditChain,
} from '../prod-batch-1/shared_primitives';
import type { ProdPrincipal } from '../prod-foundation/prod_auth_guard';

export const F18_FEATURE_CODE = 'R33-F18';
export const F18_EVENT_TYPE = 'com.signet.r33.r08_zero_knowledge_e2ee_sensitive_vault_mode.v1';

export const f18ZanzibarEdgeSchema = z.object({
  subject: z.string().min(1).max(128),
  relation: z.enum(['owner', 'vault_admin', 'custodian', 'auditor']),
  object: z.string().min(1).max(128),
});

export const f18CreateSchema = z.object({
  vaultItemId: z.string().min(1).max(128),
  classification: z.enum(['CONFIDENTIAL', 'RESTRICTED_PII', 'REGULATED_SECRET']),
  clientPublicKeyFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  wrappedDekBase64: z.string().min(16).max(1024),
  authorizedSubject: z.string().min(1).max(128),
  requiredRelation: z.enum(['owner', 'vault_admin', 'custodian', 'auditor']).default('custodian'),
  zanzibarEdges: z.array(f18ZanzibarEdgeSchema).min(1).max(64),
});

export const f18UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['SEALED', 'KEY_ROTATED', 'ACCESS_REVOKED', 'SHREDDED']),
  note: z.string().max(512).optional(),
});

export type F18CreateInput = z.infer<typeof f18CreateSchema>;
export type F18UpdateInput = z.infer<typeof f18UpdateSchema>;

export type F18PayloadState = {
  vaultItemId: string;
  classification: F18CreateInput['classification'];
  clientPublicKeyFingerprint: string;
  serverSealedDekEnvelope: ReturnType<typeof encryptAes256Gcm>;
  dekDigestSha256: string;
  authorizedSubject: string;
  requiredRelation: F18CreateInput['requiredRelation'];
  zanzibarGranted: boolean;
  vaultAttestationHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F18ServiceResult<TData> =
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

const RELATION_RANK: Record<F18CreateInput['requiredRelation'], number> = {
  auditor: 1,
  custodian: 2,
  vault_admin: 3,
  owner: 4,
};

export const evaluateZanzibarVaultAccess = (input: {
  tenantId: string;
  vaultItemId: string;
  subject: string;
  requiredRelation: F18CreateInput['requiredRelation'];
  edges: readonly z.infer<typeof f18ZanzibarEdgeSchema>[];
}): { allowed: boolean; reasonCode: 'ALLOWED' | 'CROSS_TENANT_DENIED' | 'RELATION_DENIED' } => {
  const tenantPrefix = `${input.tenantId}:`;
  if (input.subject.includes(':') && !input.subject.startsWith(tenantPrefix)) {
    return { allowed: false, reasonCode: 'CROSS_TENANT_DENIED' };
  }

  const requiredRank = RELATION_RANK[input.requiredRelation];
  for (const edge of input.edges) {
    if (edge.subject === input.subject && edge.object === input.vaultItemId) {
      if (RELATION_RANK[edge.relation] >= requiredRank) {
        return { allowed: true, reasonCode: 'ALLOWED' };
      }
    }
  }

  return { allowed: false, reasonCode: 'RELATION_DENIED' };
};

export const createF18E2eeVaultService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createVaultRecord = async (
    principal: ProdPrincipal,
    rawInput: F18CreateInput,
    idempotencyKey: string,
  ): Promise<
    F18ServiceResult<{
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
        message: 'Zero-knowledge E2EE vault is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for E2EE vault operations',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const access = evaluateZanzibarVaultAccess({
      tenantId: principal.tenantId,
      vaultItemId: rawInput.vaultItemId,
      subject: rawInput.authorizedSubject,
      requiredRelation: rawInput.requiredRelation,
      edges: rawInput.zanzibarEdges,
    });

    if (!access.allowed) {
      return {
        ok: false,
        status: 403,
        code: access.reasonCode,
        message:
          access.reasonCode === 'CROSS_TENANT_DENIED'
            ? 'Cross-tenant subject denied by Zanzibar E2EE vault boundary'
            : 'Subject lacks required Zanzibar relation for this E2EE vault item',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const dekDigestSha256 = sha256Hex(rawInput.wrappedDekBase64);
    const serverSealedDekEnvelope = encryptAes256Gcm(
      rawInput.wrappedDekBase64,
      `${deps.getSigningSecret()}:${principal.tenantId}:${rawInput.vaultItemId}`,
    );

    const requestHash = computePayloadHash({
      vaultItemId: rawInput.vaultItemId,
      classification: rawInput.classification,
      clientPublicKeyFingerprint: rawInput.clientPublicKeyFingerprint,
      dekDigestSha256,
      authorizedSubject: rawInput.authorizedSubject,
      requiredRelation: rawInput.requiredRelation,
    });

    const vaultAttestationHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.vaultItemId}:${dekDigestSha256}:${requestHash}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'SEALED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F18_EVENT_TYPE,
      source: '/api/v2/documenso/e2ee-vault',
      subject: rawInput.vaultItemId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        vaultItemId: rawInput.vaultItemId,
        classification: rawInput.classification,
        dekDigestSha256,
        zanzibarGranted: true,
        vaultAttestationHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F18PayloadState = {
      vaultItemId: rawInput.vaultItemId,
      classification: rawInput.classification,
      clientPublicKeyFingerprint: rawInput.clientPublicKeyFingerprint,
      serverSealedDekEnvelope,
      dekDigestSha256,
      authorizedSubject: rawInput.authorizedSubject,
      requiredRelation: rawInput.requiredRelation,
      zanzibarGranted: true,
      vaultAttestationHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'SEALED',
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

      const persistedPayload = persisted.record.payload_json as Partial<F18PayloadState>;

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

  const getVaultRecord = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F18ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'E2EE vault record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F18PayloadState>;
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

  const listVaultRecords = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F18ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateVaultRecord = async (
    principal: ProdPrincipal,
    id: string,
    input: F18UpdateInput,
  ): Promise<
    F18ServiceResult<{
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
        message: 'E2EE vault record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F18PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F18_EVENT_TYPE,
      source: '/api/v2/documenso/e2ee-vault',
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

    const nextPayload: F18PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the vault record and retry'
            : 'E2EE vault record not found',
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

  const deleteVaultRecord = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F18ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'E2EE vault record not found or already deleted',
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

  const formatSseForVaultRecord = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F18ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getVaultRecord(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F18PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F18_EVENT_TYPE,
        source: '/api/v2/documenso/e2ee-vault',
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
    createVaultRecord,
    getVaultRecord,
    listVaultRecords,
    updateVaultRecord,
    deleteVaultRecord,
    formatSseForVaultRecord,
  };
};
