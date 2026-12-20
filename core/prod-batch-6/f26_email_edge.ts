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
  verifyHmacSha256Hex,
} from '../prod-batch-1/shared_primitives';
import type { ProdPrincipal } from '../prod-foundation/prod_auth_guard';

export const F26_FEATURE_CODE = 'R33-F26';
export const F26_EVENT_TYPE = 'com.signet.r33.r25_branded_email_edge_inbound_reply_pipe.v1';

export const f26CreateSchema = z.object({
  envelopeId: z.string().min(1).max(128),
  senderDomain: z.string().min(3).max(160),
  recipientEmail: z.string().email(),
  subject: z.string().min(1).max(200),
  dkimSelector: z.string().min(1).max(64).default('signet2026'),
  mtaStsMode: z.enum(['ENFORCE', 'TESTING']).default('ENFORCE'),
  enqueueLatencyMs: z.number().nonnegative().default(45),
});

export const f26UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['QUEUED', 'DISPATCHED', 'DELIVERED', 'BOUNCED', 'REPLIED']),
  note: z.string().max(512).optional(),
});

export type F26CreateInput = z.infer<typeof f26CreateSchema>;
export type F26UpdateInput = z.infer<typeof f26UpdateSchema>;

export type F26PayloadState = {
  envelopeId: string;
  senderDomain: string;
  recipientEmail: string;
  subject: string;
  dkimSelector: string;
  mtaStsMode: 'ENFORCE' | 'TESTING';
  enqueueLatencyMs: number;
  withinSla: boolean;
  dkimSignatureHex: string;
  replyTokenHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F26ServiceResult<TData> =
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

export const buildSignedEmailReplyToken = (tenantId: string, envelopeId: string, signingSecret: string): string => {
  return hmacSha256Hex(`reply:${tenantId}:${envelopeId}`, signingSecret);
};

export const verifySignedEmailReplyToken = (
  tenantId: string,
  envelopeId: string,
  tokenHex: string,
  signingSecret: string,
): boolean => {
  return verifyHmacSha256Hex(`reply:${tenantId}:${envelopeId}`, signingSecret, tokenHex);
};

export const createF26EmailEdgeService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createDeliveryLog = async (
    principal: ProdPrincipal,
    rawInput: F26CreateInput,
    idempotencyKey: string,
  ): Promise<
    F26ServiceResult<{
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
        message: 'Branded email edge service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for outbound email delivery log',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const withinSla = rawInput.enqueueLatencyMs < 120;
    const requestHash = computePayloadHash({
      envelopeId: rawInput.envelopeId,
      senderDomain: rawInput.senderDomain,
      recipientEmail: rawInput.recipientEmail,
      subject: rawInput.subject,
      dkimSelector: rawInput.dkimSelector,
      mtaStsMode: rawInput.mtaStsMode,
    });

    const signingSecret = deps.getSigningSecret();
    const dkimSignatureHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.senderDomain}:${rawInput.dkimSelector}:${rawInput.recipientEmail}:${requestHash}`,
      signingSecret,
    );
    const replyTokenHex = buildSignedEmailReplyToken(principal.tenantId, rawInput.envelopeId, signingSecret);

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'QUEUED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F26_EVENT_TYPE,
      source: '/api/v2/documenso/email-edge',
      subject: rawInput.envelopeId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        envelopeId: rawInput.envelopeId,
        senderDomain: rawInput.senderDomain,
        dkimSelector: rawInput.dkimSelector,
        mtaStsMode: rawInput.mtaStsMode,
        withinSla,
        dkimSignatureHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F26PayloadState = {
      envelopeId: rawInput.envelopeId,
      senderDomain: rawInput.senderDomain,
      recipientEmail: rawInput.recipientEmail,
      subject: rawInput.subject,
      dkimSelector: rawInput.dkimSelector,
      mtaStsMode: rawInput.mtaStsMode,
      enqueueLatencyMs: rawInput.enqueueLatencyMs,
      withinSla,
      dkimSignatureHex,
      replyTokenHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'QUEUED',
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
          message: 'Idempotency-Key was already used with a different email delivery log payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F26PayloadState>;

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

  const getDeliveryLog = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F26ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Email delivery log not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F26PayloadState>;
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

  const listDeliveryLogs = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F26ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateDeliveryLog = async (
    principal: ProdPrincipal,
    id: string,
    input: F26UpdateInput,
  ): Promise<
    F26ServiceResult<{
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
        message: 'Email delivery log not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F26PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash({ status: input.status, note: input.note }),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F26_EVENT_TYPE,
      source: '/api/v2/documenso/email-edge',
      subject: existing.id,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        fromStatus: existing.status,
        toStatus: input.status,
        version: input.expectedVersion + 1,
        envelopeId: prevPayload.envelopeId,
        auditChecksum: nextAuditChecksum,
      },
    });

    const nextPayload: F26PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the email delivery log and retry'
            : 'Email delivery log not found',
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

  const deleteDeliveryLog = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F26ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Email delivery log not found or already deleted',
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

  const formatSseForDeliveryLog = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F26ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getDeliveryLog(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F26PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F26_EVENT_TYPE,
        source: '/api/v2/documenso/email-edge',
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
    createDeliveryLog,
    getDeliveryLog,
    listDeliveryLogs,
    updateDeliveryLog,
    deleteDeliveryLog,
    formatSseForDeliveryLog,
  };
};
