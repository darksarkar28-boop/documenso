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

export const F58_FEATURE_CODE = 'R33-F58';
export const F58_EVENT_TYPE = 'com.signet.r33.remote_online_notarization_ron.v1';

export const f58CreateSchema = z.object({
  envelopeId: z.string().min(2).max(128),
  notaryCommissionId: z.string().min(3).max(64),
  jurisdiction: z.string().min(2).max(16),
  kbaPassed: z.boolean(),
  avRecordingSha256Hex: z.string().regex(/^[a-f0-9]{64}$/),
  journalEntrySequence: z.number().int().positive(),
});

export const f58UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['NOTARIZED_SEALED', 'JOURNAL_ARCHIVED', 'DISPUTED', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F58CreateInput = z.infer<typeof f58CreateSchema>;
export type F58UpdateInput = z.infer<typeof f58UpdateSchema>;

export type F58PayloadState = {
  envelopeId: string;
  notaryCommissionId: string;
  jurisdiction: string;
  kbaPassed: boolean;
  avRecordingSha256Hex: string;
  journalEntrySequence: number;
  journalDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F58ServiceResult<TData> =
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

export const validateRonNotarizationSession = (input: {
  kbaPassed: boolean;
}): { ok: true } | { ok: false; code: 'RON_KBA_NOT_PASSED'; message: string } => {
  if (!input.kbaPassed) {
    return {
      ok: false,
      code: 'RON_KBA_NOT_PASSED',
      message: 'Remote Online Notarization requires passed knowledge-based authentication (KBA)',
    };
  }

  return { ok: true };
};

export const createF58RonService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createRonSession = async (
    principal: ProdPrincipal,
    rawInput: F58CreateInput,
    idempotencyKey: string,
  ): Promise<
    F58ServiceResult<{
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
        message: 'Remote Online Notarization service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for Remote Online Notarization',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const validation = validateRonNotarizationSession({
      kbaPassed: rawInput.kbaPassed,
    });
    if (!validation.ok) {
      return {
        ok: false,
        status: 403,
        code: validation.code,
        message: validation.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const requestHash = computePayloadHash({
      envelopeId: rawInput.envelopeId,
      notaryCommissionId: rawInput.notaryCommissionId,
      jurisdiction: rawInput.jurisdiction,
      kbaPassed: rawInput.kbaPassed,
      avRecordingSha256Hex: rawInput.avRecordingSha256Hex,
      journalEntrySequence: rawInput.journalEntrySequence,
    });

    const journalDigestHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.envelopeId}:${rawInput.notaryCommissionId}:${rawInput.jurisdiction}:${rawInput.journalEntrySequence}:${rawInput.avRecordingSha256Hex}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'NOTARIZED_SEALED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F58_EVENT_TYPE,
      source: '/api/v2/documenso/remote-online-notarization',
      subject: rawInput.envelopeId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        envelopeId: rawInput.envelopeId,
        notaryCommissionId: rawInput.notaryCommissionId,
        jurisdiction: rawInput.jurisdiction,
        journalEntrySequence: rawInput.journalEntrySequence,
        journalDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F58PayloadState = {
      envelopeId: rawInput.envelopeId,
      notaryCommissionId: rawInput.notaryCommissionId,
      jurisdiction: rawInput.jurisdiction,
      kbaPassed: rawInput.kbaPassed,
      avRecordingSha256Hex: rawInput.avRecordingSha256Hex,
      journalEntrySequence: rawInput.journalEntrySequence,
      journalDigestHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'NOTARIZED_SEALED',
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
          message: 'Idempotency-Key was already used with a different RON notarization payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F58PayloadState>;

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

  const getRonSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F58ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'RON notarization session not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F58PayloadState>;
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

  const listRonSessions = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F58ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateRonSession = async (
    principal: ProdPrincipal,
    id: string,
    input: F58UpdateInput,
  ): Promise<
    F58ServiceResult<{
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
        message: 'RON notarization session not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F58PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F58_EVENT_TYPE,
      source: '/api/v2/documenso/remote-online-notarization',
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

    const nextPayload: F58PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the RON session and retry'
            : 'RON notarization session not found',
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

  const deleteRonSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F58ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'RON notarization session not found or already deleted',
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

  const formatSseForRonSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F58ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getRonSession(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F58PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F58_EVENT_TYPE,
        source: '/api/v2/documenso/remote-online-notarization',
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
    createRonSession,
    getRonSession,
    listRonSessions,
    updateRonSession,
    deleteRonSession,
    formatSseForRonSession,
  };
};
