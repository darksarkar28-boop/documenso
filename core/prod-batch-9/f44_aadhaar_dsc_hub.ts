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

export const F44_FEATURE_CODE = 'R33-F44';
export const F44_EVENT_TYPE = 'com.signet.r33.india_aadhaar_esign_dsc_token_hub.v1';

export const f44AuthChannelSchema = z.enum(['AADHAAR_OTP', 'AADHAAR_BIOMETRIC', 'USB_DSC_TOKEN']);

export const f44StatusSchema = z.enum(['OTP_SENT', 'ASYNC_POLL_PENDING', 'SIGNED_IT_ACT_2000', 'FAILED']);

export const f44CreateSchema = z.object({
  envelopeId: z.string().min(2).max(128),
  authChannel: f44AuthChannelSchema,
  aspCode: z.string().min(2).max(64),
  signerVidLast4: z.string().regex(/^[0-9]{4}$/),
  documentSha256Hex: z.string().regex(/^[a-f0-9]{64}$/),
  uidaiResponsive: z.boolean().default(true),
});

export const f44UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: f44StatusSchema,
  note: z.string().max(512).optional(),
});

export type F44CreateInput = z.infer<typeof f44CreateSchema>;
export type F44UpdateInput = z.infer<typeof f44UpdateSchema>;

export type F44SignFlowResolution = {
  initialStatus: 'ASYNC_POLL_PENDING' | 'SIGNED_IT_ACT_2000';
  pollIntervalMs: number;
  complianceStandard: 'IT_ACT_2000_CCA';
};

export type F44PayloadState = {
  envelopeId: string;
  authChannel: F44CreateInput['authChannel'];
  aspCode: string;
  signerVidLast4: string;
  documentSha256Hex: string;
  uidaiResponsive: boolean;
  pollIntervalMs: number;
  complianceStandard: 'IT_ACT_2000_CCA';
  transactionHashHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F44ServiceResult<TData> =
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

export const resolveAadhaarSignFlow = (
  authChannel: F44CreateInput['authChannel'],
  uidaiResponsive: boolean,
): F44SignFlowResolution => {
  if (authChannel === 'AADHAAR_OTP' && !uidaiResponsive) {
    return {
      initialStatus: 'ASYNC_POLL_PENDING',
      pollIntervalMs: 3000,
      complianceStandard: 'IT_ACT_2000_CCA',
    };
  }

  return {
    initialStatus: 'SIGNED_IT_ACT_2000',
    pollIntervalMs: 0,
    complianceStandard: 'IT_ACT_2000_CCA',
  };
};

export const createF44AadhaarDscHubService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createSignTransaction = async (
    principal: ProdPrincipal,
    rawInput: F44CreateInput,
    idempotencyKey: string,
  ): Promise<
    F44ServiceResult<{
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
        message: 'India Aadhaar eSign & DSC Token Hub is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for Aadhaar eSign and DSC transactions',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const flow = resolveAadhaarSignFlow(rawInput.authChannel, rawInput.uidaiResponsive);

    const requestHash = computePayloadHash({
      envelopeId: rawInput.envelopeId,
      authChannel: rawInput.authChannel,
      aspCode: rawInput.aspCode,
      signerVidLast4: rawInput.signerVidLast4,
      documentSha256Hex: rawInput.documentSha256Hex,
      uidaiResponsive: rawInput.uidaiResponsive,
    });

    const hmacInput = [
      principal.tenantId,
      principal.actorId,
      rawInput.envelopeId,
      rawInput.aspCode,
      rawInput.signerVidLast4,
      requestHash,
    ].join(':');
    const transactionHashHex = hmacSha256Hex(hmacInput, deps.getSigningSecret());

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: flow.initialStatus,
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F44_EVENT_TYPE,
      source: '/api/v2/documenso/aadhaar-dsc-hub',
      subject: `${rawInput.envelopeId}:${rawInput.authChannel}`,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        envelopeId: rawInput.envelopeId,
        authChannel: rawInput.authChannel,
        aspCode: rawInput.aspCode,
        signerVidLast4: rawInput.signerVidLast4,
        documentSha256Hex: rawInput.documentSha256Hex,
        initialStatus: flow.initialStatus,
        pollIntervalMs: flow.pollIntervalMs,
        complianceStandard: flow.complianceStandard,
        transactionHashHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F44PayloadState = {
      envelopeId: rawInput.envelopeId,
      authChannel: rawInput.authChannel,
      aspCode: rawInput.aspCode,
      signerVidLast4: rawInput.signerVidLast4,
      documentSha256Hex: rawInput.documentSha256Hex,
      uidaiResponsive: rawInput.uidaiResponsive,
      pollIntervalMs: flow.pollIntervalMs,
      complianceStandard: flow.complianceStandard,
      transactionHashHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: flow.initialStatus,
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
          message: 'Idempotency-Key was already used with a different Aadhaar eSign/DSC transaction payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F44PayloadState>;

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

  const getSignTransaction = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F44ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Aadhaar eSign/DSC transaction not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F44PayloadState>;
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

  const listSignTransactions = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F44ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateSignTransaction = async (
    principal: ProdPrincipal,
    id: string,
    input: F44UpdateInput,
  ): Promise<
    F44ServiceResult<{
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
        message: 'Aadhaar eSign/DSC transaction not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F44PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F44_EVENT_TYPE,
      source: '/api/v2/documenso/aadhaar-dsc-hub',
      subject: existing.id,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        fromStatus: existing.status,
        toStatus: input.status,
        version: input.expectedVersion + 1,
        complianceStandard: 'IT_ACT_2000_CCA',
        auditChecksum: nextAuditChecksum,
      },
    });

    const nextPayload: F44PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the transaction and retry'
            : 'Aadhaar eSign/DSC transaction not found',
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

  const deleteSignTransaction = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F44ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Aadhaar eSign/DSC transaction not found or already deleted',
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

  const formatSseForSignTransaction = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F44ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getSignTransaction(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F44PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F44_EVENT_TYPE,
        source: '/api/v2/documenso/aadhaar-dsc-hub',
        subject: found.data.record.id,
        data: {
          status: found.data.record.status,
          version: found.data.record.version,
          complianceStandard: 'IT_ACT_2000_CCA',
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
    createSignTransaction,
    getSignTransaction,
    listSignTransactions,
    updateSignTransaction,
    deleteSignTransaction,
    formatSseForSignTransaction,
  };
};
