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

export const F37_FEATURE_CODE = 'R33-F37';
export const F37_EVENT_TYPE = 'com.signet.r33.cross_org_federated_sharing_data_marketplace.v1';

export const f37CreateSchema = z.object({
  partnerOrgId: z.string().min(2).max(128),
  offeredCapabilities: z.array(z.string().min(1).max(64)).min(1).max(20),
  requestedCapabilities: z.array(z.string().min(1).max(64)).min(1).max(20),
  encryptionMode: z.enum(['E2EE_R08', 'TLS_MUTUAL']),
  negotiationLatencyMs: z.number().nonnegative().default(18),
});

export const f37UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['NEGOTIATED', 'ACTIVE', 'SUSPENDED', 'REVOKED']),
  note: z.string().max(512).optional(),
});

export type F37CreateInput = z.infer<typeof f37CreateSchema>;
export type F37UpdateInput = z.infer<typeof f37UpdateSchema>;

export type F37PayloadState = {
  partnerOrgId: string;
  offeredCapabilities: string[];
  requestedCapabilities: string[];
  agreedCapabilities: string[];
  encryptionMode: F37CreateInput['encryptionMode'];
  negotiationLatencyMs: number;
  withinNegotiationSla: boolean;
  manifestSignatureHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F37ServiceResult<TData> =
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

export const negotiateFederationCapabilities = (
  tenantId: string,
  partnerOrgId: string,
  offeredCapabilities: readonly string[],
  requestedCapabilities: readonly string[],
):
  | { ok: true; agreedCapabilities: string[] }
  | { ok: false; code: 'SELF_FEDERATION_DENIED' | 'NO_SHARED_CAPABILITY' } => {
  if (partnerOrgId === tenantId) {
    return {
      ok: false,
      code: 'SELF_FEDERATION_DENIED',
    };
  }

  const requestedSet = new Set(requestedCapabilities);
  const agreedSet = new Set<string>();
  for (const capability of offeredCapabilities) {
    if (requestedSet.has(capability)) {
      agreedSet.add(capability);
    }
  }

  const agreedCapabilities = Array.from(agreedSet).sort();
  if (agreedCapabilities.length === 0) {
    return {
      ok: false,
      code: 'NO_SHARED_CAPABILITY',
    };
  }

  return {
    ok: true,
    agreedCapabilities,
  };
};

export const createF37FederatedSharingService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createFederationLink = async (
    principal: ProdPrincipal,
    rawInput: F37CreateInput,
    idempotencyKey: string,
  ): Promise<
    F37ServiceResult<{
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
        message: 'Federated sharing service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for federation link negotiation',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const negotiation = negotiateFederationCapabilities(
      principal.tenantId,
      rawInput.partnerOrgId,
      rawInput.offeredCapabilities,
      rawInput.requestedCapabilities,
    );
    if (!negotiation.ok) {
      return {
        ok: false,
        status: 400,
        code: negotiation.code,
        message:
          negotiation.code === 'SELF_FEDERATION_DENIED'
            ? 'A tenant cannot negotiate a federation link with itself'
            : 'No shared capabilities found between offered and requested lists',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const withinNegotiationSla = rawInput.negotiationLatencyMs < 50;
    const requestHash = computePayloadHash({
      partnerOrgId: rawInput.partnerOrgId,
      offeredCapabilities: rawInput.offeredCapabilities,
      requestedCapabilities: rawInput.requestedCapabilities,
      agreedCapabilities: negotiation.agreedCapabilities,
      encryptionMode: rawInput.encryptionMode,
    });

    const manifestSignatureHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.partnerOrgId}:${rawInput.encryptionMode}:${requestHash}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'NEGOTIATED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F37_EVENT_TYPE,
      source: '/api/v2/documenso/federated-sharing',
      subject: `${principal.tenantId}:${rawInput.partnerOrgId}`,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        partnerOrgId: rawInput.partnerOrgId,
        agreedCapabilities: negotiation.agreedCapabilities,
        encryptionMode: rawInput.encryptionMode,
        negotiationLatencyMs: rawInput.negotiationLatencyMs,
        withinNegotiationSla,
        manifestSignatureHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F37PayloadState = {
      partnerOrgId: rawInput.partnerOrgId,
      offeredCapabilities: rawInput.offeredCapabilities,
      requestedCapabilities: rawInput.requestedCapabilities,
      agreedCapabilities: negotiation.agreedCapabilities,
      encryptionMode: rawInput.encryptionMode,
      negotiationLatencyMs: rawInput.negotiationLatencyMs,
      withinNegotiationSla,
      manifestSignatureHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'NEGOTIATED',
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
          message: 'Idempotency-Key was already used with a different federation link payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F37PayloadState>;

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

  const getFederationLink = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F37ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Federation link record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F37PayloadState>;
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

  const listFederationLinks = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F37ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateFederationLink = async (
    principal: ProdPrincipal,
    id: string,
    input: F37UpdateInput,
  ): Promise<
    F37ServiceResult<{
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
        message: 'Federation link record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F37PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F37_EVENT_TYPE,
      source: '/api/v2/documenso/federated-sharing',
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

    const nextPayload: F37PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the federation link record and retry'
            : 'Federation link record not found',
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

  const deleteFederationLink = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F37ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Federation link record not found or already deleted',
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

  const formatSseForFederationLink = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F37ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getFederationLink(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F37PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F37_EVENT_TYPE,
        source: '/api/v2/documenso/federated-sharing',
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
    createFederationLink,
    getFederationLink,
    listFederationLinks,
    updateFederationLink,
    deleteFederationLink,
    formatSseForFederationLink,
  };
};
