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

export const F43_FEATURE_CODE = 'R33-F43';
export const F43_EVENT_TYPE = 'com.signet.r33.multi_provider_eidas_qes_csc_v2.v1';

export const f43QtspSchema = z.object({
  provider: z.enum(['SWISSCOM', 'NAMIRIAL', 'INFOCERT']),
  healthy: z.boolean(),
});

export const f43CreateSchema = z.object({
  envelopeId: z.string().min(2).max(128),
  credentialId: z.string().min(2).max(128),
  documentSha256Hex: z.string().regex(/^[a-f0-9]{64}$/),
  qtspPriorityList: z.array(f43QtspSchema).min(1).max(3),
  handshakeLatencyMs: z.number().nonnegative().default(940),
});

export const f43UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['SAD_ISSUED', 'QES_SIGNED', 'QTSP_FAILOVER', 'REVOKED']),
  note: z.string().max(512).optional(),
});

export type F43CreateInput = z.infer<typeof f43CreateSchema>;
export type F43UpdateInput = z.infer<typeof f43UpdateSchema>;

export type F43PayloadState = {
  envelopeId: string;
  credentialId: string;
  documentSha256Hex: string;
  selectedQtsp: 'SWISSCOM' | 'NAMIRIAL' | 'INFOCERT';
  failoverUsed: boolean;
  cscProtocolVersion: 'CSC_V2_OAUTH2_SAD';
  withinHandshakeSla: boolean;
  sadBindingHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F43ServiceResult<TData> =
  | {
      ok: true;
      status: 200 | 201;
      data: TData;
      latencyMs: number;
    }
  | {
      ok: false;
      status: 400 | 404 | 409 | 429 | 503;
      code: string;
      message: string;
      latencyMs: number;
    };

export const selectHealthyQtspProvider = (
  providers: readonly z.infer<typeof f43QtspSchema>[],
):
  | { ok: true; selectedProvider: 'SWISSCOM' | 'NAMIRIAL' | 'INFOCERT'; failoverUsed: boolean }
  | { ok: false; code: 'ALL_QTSP_UNAVAILABLE' } => {
  const idx = providers.findIndex((item) => item.healthy);
  if (idx === -1) {
    return {
      ok: false,
      code: 'ALL_QTSP_UNAVAILABLE',
    };
  }

  const chosen = providers[idx];
  if (!chosen) {
    return {
      ok: false,
      code: 'ALL_QTSP_UNAVAILABLE',
    };
  }

  return {
    ok: true,
    selectedProvider: chosen.provider,
    failoverUsed: idx > 0,
  };
};

export const createF43EidasQesCscV2Service = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createQesSession = async (
    principal: ProdPrincipal,
    rawInput: F43CreateInput,
    idempotencyKey: string,
  ): Promise<
    F43ServiceResult<{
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
        message: 'CSC v2 eIDAS QES routing is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for CSC v2 eIDAS QES sessions',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const qtspChoice = selectHealthyQtspProvider(rawInput.qtspPriorityList);
    if (!qtspChoice.ok) {
      return {
        ok: false,
        status: 503,
        code: qtspChoice.code,
        message: 'All configured EU QTSP providers are unavailable; retry when a provider recovers',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const initialStatus = qtspChoice.failoverUsed ? 'QTSP_FAILOVER' : 'SAD_ISSUED';
    const withinHandshakeSla = rawInput.handshakeLatencyMs < 2500;

    const requestHash = computePayloadHash({
      envelopeId: rawInput.envelopeId,
      credentialId: rawInput.credentialId,
      documentSha256Hex: rawInput.documentSha256Hex,
      selectedQtsp: qtspChoice.selectedProvider,
    });

    const sadBindingHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.envelopeId}:${rawInput.credentialId}:${rawInput.documentSha256Hex}:${qtspChoice.selectedProvider}`,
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
      type: F43_EVENT_TYPE,
      source: '/api/v2/documenso/eidas-qes-csc-v2',
      subject: `${rawInput.envelopeId}:${qtspChoice.selectedProvider}`,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        envelopeId: rawInput.envelopeId,
        selectedQtsp: qtspChoice.selectedProvider,
        failoverUsed: qtspChoice.failoverUsed,
        withinHandshakeSla,
        sadBindingHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F43PayloadState = {
      envelopeId: rawInput.envelopeId,
      credentialId: rawInput.credentialId,
      documentSha256Hex: rawInput.documentSha256Hex,
      selectedQtsp: qtspChoice.selectedProvider,
      failoverUsed: qtspChoice.failoverUsed,
      cscProtocolVersion: 'CSC_V2_OAUTH2_SAD',
      withinHandshakeSla,
      sadBindingHex,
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
          message: 'Idempotency-Key was already used with a different CSC v2 QES payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F43PayloadState>;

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

  const getQesSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F43ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'CSC v2 QES session not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F43PayloadState>;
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

  const listQesSessions = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F43ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateQesSession = async (
    principal: ProdPrincipal,
    id: string,
    input: F43UpdateInput,
  ): Promise<
    F43ServiceResult<{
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
        message: 'CSC v2 QES session not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F43PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F43_EVENT_TYPE,
      source: '/api/v2/documenso/eidas-qes-csc-v2',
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

    const nextPayload: F43PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the QES session and retry'
            : 'CSC v2 QES session not found',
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

  const deleteQesSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F43ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'CSC v2 QES session not found or already deleted',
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

  const formatSseForQesSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F43ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getQesSession(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F43PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F43_EVENT_TYPE,
        source: '/api/v2/documenso/eidas-qes-csc-v2',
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
    createQesSession,
    getQesSession,
    listQesSessions,
    updateQesSession,
    deleteQesSession,
    formatSseForQesSession,
  };
};
