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

export const F52_FEATURE_CODE = 'R33-F52';
export const F52_EVENT_TYPE = 'com.signet.r33.r35_vdr_clickwrap_nda_unlock_gate.v1';

export const f52CreateSchema = z.object({
  dataRoomId: z.string().min(2).max(128),
  bidderEmail: z.string().email(),
  ndaEnvelopeId: z.string().min(2).max(128),
  ndaPadesSealed: z.boolean(),
  unlockLatencyMs: z.number().nonnegative().default(180),
});

export const f52UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['VDR_UNLOCKED', 'ACCESS_REVOKED', 'NDA_ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F52CreateInput = z.infer<typeof f52CreateSchema>;
export type F52UpdateInput = z.infer<typeof f52UpdateSchema>;

export type F52PayloadState = {
  dataRoomId: string;
  bidderEmail: string;
  ndaEnvelopeId: string;
  ndaPadesSealed: true;
  unlockLatencyMs: number;
  withinUnlockSla: boolean;
  vdrBidderTokenDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F52ServiceResult<TData> =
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

export const evaluateVdrNdaGate = (
  ndaPadesSealed: boolean,
): { ok: true } | { ok: false; code: 'NDA_NOT_SEALED'; message: string } => {
  if (!ndaPadesSealed) {
    return {
      ok: false,
      code: 'NDA_NOT_SEALED',
      message: 'R35 VDR bidder unlock token requires a sealed PAdES NDA envelope',
    };
  }

  return { ok: true };
};

export const createF52VdrNdaUnlockGateService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createUnlockGate = async (
    principal: ProdPrincipal,
    rawInput: F52CreateInput,
    idempotencyKey: string,
  ): Promise<
    F52ServiceResult<{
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
        message: 'R35 VDR Clickwrap & NDA Unlock Gate is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for VDR NDA unlock gates',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const gateCheck = evaluateVdrNdaGate(rawInput.ndaPadesSealed);
    if (!gateCheck.ok) {
      return {
        ok: false,
        status: 403,
        code: gateCheck.code,
        message: gateCheck.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const initialStatus = 'VDR_UNLOCKED';
    const withinUnlockSla = rawInput.unlockLatencyMs < 400;

    const requestHash = computePayloadHash({
      dataRoomId: rawInput.dataRoomId,
      bidderEmail: rawInput.bidderEmail,
      ndaEnvelopeId: rawInput.ndaEnvelopeId,
      ndaPadesSealed: rawInput.ndaPadesSealed,
    });

    const vdrBidderTokenDigestHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.dataRoomId}:${rawInput.bidderEmail}:${rawInput.ndaEnvelopeId}:${requestHash}`,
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
      type: F52_EVENT_TYPE,
      source: '/api/v2/documenso/vdr-nda-unlock-gate',
      subject: `${rawInput.dataRoomId}:${rawInput.ndaEnvelopeId}`,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        dataRoomId: rawInput.dataRoomId,
        bidderEmail: rawInput.bidderEmail,
        ndaEnvelopeId: rawInput.ndaEnvelopeId,
        ndaPadesSealed: true,
        withinUnlockSla,
        vdrBidderTokenDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F52PayloadState = {
      dataRoomId: rawInput.dataRoomId,
      bidderEmail: rawInput.bidderEmail,
      ndaEnvelopeId: rawInput.ndaEnvelopeId,
      ndaPadesSealed: true,
      unlockLatencyMs: rawInput.unlockLatencyMs,
      withinUnlockSla,
      vdrBidderTokenDigestHex,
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
          message: 'Idempotency-Key was already used with a different VDR NDA unlock gate payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F52PayloadState>;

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

  const getUnlockGate = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F52ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'VDR NDA unlock gate not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F52PayloadState>;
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

  const listUnlockGates = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F52ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateUnlockGate = async (
    principal: ProdPrincipal,
    id: string,
    input: F52UpdateInput,
  ): Promise<
    F52ServiceResult<{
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
        message: 'VDR NDA unlock gate not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F52PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F52_EVENT_TYPE,
      source: '/api/v2/documenso/vdr-nda-unlock-gate',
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

    const nextPayload: F52PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the VDR NDA unlock gate and retry'
            : 'VDR NDA unlock gate not found',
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

  const deleteUnlockGate = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F52ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'VDR NDA unlock gate not found or already deleted',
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

  const formatSseForUnlockGate = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F52ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getUnlockGate(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F52PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F52_EVENT_TYPE,
        source: '/api/v2/documenso/vdr-nda-unlock-gate',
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
    createUnlockGate,
    getUnlockGate,
    listUnlockGates,
    updateUnlockGate,
    deleteUnlockGate,
    formatSseForUnlockGate,
  };
};
