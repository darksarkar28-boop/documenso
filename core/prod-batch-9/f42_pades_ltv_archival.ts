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

export const F42_FEATURE_CODE = 'R33-F42';
export const F42_EVENT_TYPE = 'com.signet.r33.pades_b_ltv_rfc_3161_archival.v1';

export const f42TsaEndpointSchema = z.object({
  url: z.string().url(),
  healthy: z.boolean(),
});

export const f42CreateSchema = z.object({
  envelopeId: z.string().min(2).max(128),
  documentSha256Hex: z.string().regex(/^[a-f0-9]{64}$/),
  tsaEndpoints: z.array(f42TsaEndpointSchema).min(1).max(5),
  embedOcspCrl: z.boolean().default(true),
  retentionYears: z.number().int().min(10).max(50).default(10),
  sealLatencyMs: z.number().nonnegative().default(185),
});

export const f42UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['SEALED_LTV', 'RESEALED_LTA', 'TSA_DEGRADED', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F42TsaEndpoint = z.infer<typeof f42TsaEndpointSchema>;
export type F42CreateInput = z.infer<typeof f42CreateSchema>;
export type F42UpdateInput = z.infer<typeof f42UpdateSchema>;

export type F42TsaSelectionResult =
  | {
      ok: true;
      selectedUrl: string;
      failoverUsed: boolean;
    }
  | {
      ok: false;
      code: 'ALL_TSA_UNAVAILABLE';
    };

export type F42PayloadState = {
  envelopeId: string;
  documentSha256Hex: string;
  tsaEndpoints: F42TsaEndpoint[];
  selectedTsaUrl: string;
  failoverUsed: boolean;
  embedOcspCrl: boolean;
  retentionYears: number;
  sealLatencyMs: number;
  withinSealSla: boolean;
  ltvSealDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F42ServiceResult<TData> =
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

export const selectHealthyTsaEndpoint = (tsaEndpoints: readonly F42TsaEndpoint[]): F42TsaSelectionResult => {
  const index = tsaEndpoints.findIndex((endpoint) => endpoint.healthy === true);

  if (index === -1) {
    return {
      ok: false,
      code: 'ALL_TSA_UNAVAILABLE',
    };
  }

  const selected = tsaEndpoints[index];
  if (!selected) {
    return {
      ok: false,
      code: 'ALL_TSA_UNAVAILABLE',
    };
  }

  return {
    ok: true,
    selectedUrl: selected.url,
    failoverUsed: index > 0,
  };
};

export const createF42PadesLtvArchivalService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createLtvSeal = async (
    principal: ProdPrincipal,
    rawInput: F42CreateInput,
    idempotencyKey: string,
  ): Promise<
    F42ServiceResult<{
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
        message: 'PAdES-B-LTV archival sealing is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for PAdES-B-LTV archival seals',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const tsaSelection = selectHealthyTsaEndpoint(rawInput.tsaEndpoints);
    if (!tsaSelection.ok) {
      return {
        ok: false,
        status: 503,
        code: tsaSelection.code,
        message: 'All configured RFC 3161 TSA endpoints are currently unavailable',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const withinSealSla = rawInput.sealLatencyMs < 350;

    const requestHash = computePayloadHash({
      envelopeId: rawInput.envelopeId,
      documentSha256Hex: rawInput.documentSha256Hex,
      tsaEndpoints: rawInput.tsaEndpoints,
      embedOcspCrl: rawInput.embedOcspCrl,
      retentionYears: rawInput.retentionYears,
      sealLatencyMs: rawInput.sealLatencyMs,
    });

    const ltvSealDigestHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.envelopeId}:${rawInput.documentSha256Hex}:${tsaSelection.selectedUrl}:${rawInput.retentionYears}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'SEALED_LTV',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F42_EVENT_TYPE,
      source: '/api/v2/documenso/pades-ltv-archival',
      subject: `${rawInput.envelopeId}:${rawInput.retentionYears}y`,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        envelopeId: rawInput.envelopeId,
        documentSha256Hex: rawInput.documentSha256Hex,
        selectedTsaUrl: tsaSelection.selectedUrl,
        failoverUsed: tsaSelection.failoverUsed,
        embedOcspCrl: rawInput.embedOcspCrl,
        retentionYears: rawInput.retentionYears,
        withinSealSla,
        ltvSealDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F42PayloadState = {
      envelopeId: rawInput.envelopeId,
      documentSha256Hex: rawInput.documentSha256Hex,
      tsaEndpoints: rawInput.tsaEndpoints,
      selectedTsaUrl: tsaSelection.selectedUrl,
      failoverUsed: tsaSelection.failoverUsed,
      embedOcspCrl: rawInput.embedOcspCrl,
      retentionYears: rawInput.retentionYears,
      sealLatencyMs: rawInput.sealLatencyMs,
      withinSealSla,
      ltvSealDigestHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'SEALED_LTV',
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
          message: 'Idempotency-Key was already used with a different PAdES-B-LTV archival payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F42PayloadState>;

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

  const getLtvSeal = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F42ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'PAdES-B-LTV archival seal not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F42PayloadState>;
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

  const listLtvSeals = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F42ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateLtvSeal = async (
    principal: ProdPrincipal,
    id: string,
    input: F42UpdateInput,
  ): Promise<
    F42ServiceResult<{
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
        message: 'PAdES-B-LTV archival seal not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F42PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F42_EVENT_TYPE,
      source: '/api/v2/documenso/pades-ltv-archival',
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

    const nextPayload: F42PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the PAdES-B-LTV seal and retry'
            : 'PAdES-B-LTV archival seal not found',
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

  const deleteLtvSeal = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F42ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'PAdES-B-LTV archival seal not found or already deleted',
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

  const formatSseForLtvSeal = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F42ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getLtvSeal(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F42PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F42_EVENT_TYPE,
        source: '/api/v2/documenso/pades-ltv-archival',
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
    createLtvSeal,
    getLtvSeal,
    listLtvSeals,
    updateLtvSeal,
    deleteLtvSeal,
    formatSseForLtvSeal,
  };
};
