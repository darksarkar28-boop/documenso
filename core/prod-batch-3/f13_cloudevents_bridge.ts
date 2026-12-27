import { isIP } from 'node:net';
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
import { type QueueConfig, type QueuedEvent, sealDelivery } from './f13_subscriptions';

export const F13_FEATURE_CODE = 'R33-F13';
export const F13_EVENT_TYPE = 'com.signet.r33.r03_cloudevents_durable_workflow_bridge.v1';

export const f13CreateSchema = z.object({
  workflowId: z.string().min(1).max(128),
  sourceEventType: z.string().min(1).max(128),
  targetWebhookUrl: z.string().url().max(2048),
  deliveryGuarantee: z.enum(['AT_LEAST_ONCE', 'EXACTLY_ONCE_IDEMPOTENT']),
  partitionKey: z.string().min(1).max(128),
  maxAttempts: z.number().int().min(1).max(12).default(5),
  queueDelivery: z.boolean().default(false),
  eventPayload: z.record(z.string(), z.unknown()),
  cursorSequence: z.number().int().min(0).default(0),
});

// Only the worker can claim a lease or publish a delivery receipt.
export const f13UpdateSchema = z
  .object({
    expectedVersion: z.number().int().positive(),
    status: z.literal('ENQUEUED'),
    note: z.string().trim().min(1).max(512),
  })
  .strict();

export type F13CreateInput = z.infer<typeof f13CreateSchema>;
export type F13UpdateInput = z.infer<typeof f13UpdateSchema>;

export type F13SignedOutboxEnvelope = {
  envelope: CloudEventEnvelope<Record<string, unknown>>;
  deliverySignatureHex: string;
  partitionCursorHash: string;
};

export type F13PayloadState = {
  delivery?: QueuedEvent;
  nextAttemptAt?: number;
  replayCount?: number;
  workflowId: string;
  sourceEventType: string;
  targetWebhookUrl: string;
  deliveryGuarantee: F13CreateInput['deliveryGuarantee'];
  partitionKey: string;
  maxAttempts: number;
  eventPayload: Record<string, unknown>;
  cursorSequence: number;
  attemptCount: number;
  lastHttpStatus?: number;
  deliverySignatureHex: string;
  partitionCursorHash: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F13ServiceResult<TData> =
  | {
      ok: true;
      status: 200 | 201;
      data: TData;
      latencyMs: number;
    }
  | {
      ok: false;
      status: 400 | 404 | 409 | 422 | 429 | 503;
      code: string;
      message: string;
      latencyMs: number;
    };

export const isAllowedWebhook = (rawUrl: string, allowedOrigins: readonly string[]) => {
  try {
    const url = new URL(rawUrl);
    const host = url.hostname;
    if (
      url.protocol !== 'https:' ||
      url.port ||
      url.username ||
      url.password ||
      url.hash ||
      url.search ||
      rawUrl.includes('\\')
    ) {
      return false;
    }
    if (
      isIP(host) ||
      !/^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(host) ||
      /\.(?:localhost|local|internal|lan|home|arpa)$/.test(host)
    ) {
      return false;
    }
    return allowedOrigins.includes(url.origin);
  } catch {
    return false;
  }
};

export const buildSignedOutboxEnvelope = (params: {
  tenantId: string;
  actorId: string;
  workflowId: string;
  sourceEventType: string;
  targetWebhookUrl: string;
  deliveryGuarantee: F13CreateInput['deliveryGuarantee'];
  partitionKey: string;
  cursorSequence: number;
  eventPayload: Record<string, unknown>;
  signingSecret: string;
  auditChecksum: string;
}): F13SignedOutboxEnvelope => {
  const partitionCursorHash = computePayloadHash({
    tenantId: params.tenantId,
    workflowId: params.workflowId,
    partitionKey: params.partitionKey,
    cursorSequence: params.cursorSequence,
  });

  const payloadDigest = computePayloadHash(params.eventPayload);
  const signingInput = [
    params.tenantId,
    params.workflowId,
    params.sourceEventType,
    params.targetWebhookUrl,
    partitionCursorHash,
    payloadDigest,
  ].join(':');
  const deliverySignatureHex = hmacSha256Hex(signingInput, params.signingSecret);

  const envelope = createCloudEvent({
    type: F13_EVENT_TYPE,
    source: '/api/v2/documenso/cloudevents-bridge',
    subject: params.workflowId,
    data: {
      tenantId: params.tenantId,
      actorId: params.actorId,
      workflowId: params.workflowId,
      sourceEventType: params.sourceEventType,
      targetWebhookUrl: params.targetWebhookUrl,
      deliveryGuarantee: params.deliveryGuarantee,
      partitionKey: params.partitionKey,
      cursorSequence: params.cursorSequence,
      partitionCursorHash,
      deliverySignatureHex,
      auditChecksum: params.auditChecksum,
      eventPayload: params.eventPayload,
    },
  });

  return {
    envelope,
    deliverySignatureHex,
    partitionCursorHash,
  };
};

export const createF13CloudEventsBridgeService = (deps: {
  repository: FeatureStateRepository;
  allowedOrigins?: readonly string[];
  queue?: QueueConfig;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createOutboxItem = async (
    principal: ProdPrincipal,
    rawInput: F13CreateInput,
    idempotencyKey: string,
  ): Promise<
    F13ServiceResult<{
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
        message: 'CloudEvents durable workflow bridge is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for CloudEvents durable workflow bridge',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    if (!isAllowedWebhook(rawInput.targetWebhookUrl, deps.allowedOrigins ?? [])) {
      return {
        ok: false,
        status: 422,
        code: 'WEBHOOK_ORIGIN_DENIED',
        message: 'Select an approved HTTPS destination with no credentials, query or fragment',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const route = deps.queue?.routes.find(
      (item) =>
        item.tenantId === principal.tenantId &&
        item.workflowId === rawInput.workflowId &&
        item.targetWebhookUrl === rawInput.targetWebhookUrl,
    );
    if (rawInput.queueDelivery && (!route || !deps.queue)) {
      return {
        ok: false,
        status: 422,
        code: 'SUBSCRIPTION_REQUIRED',
        message: 'An enabled subscription must match this tenant, workflow and destination.',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }
    const requestHash = computePayloadHash(rawInput);
    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'ENQUEUED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const signedOutbox = buildSignedOutboxEnvelope({
      tenantId: principal.tenantId,
      actorId: principal.actorId,
      workflowId: rawInput.workflowId,
      sourceEventType: rawInput.sourceEventType,
      targetWebhookUrl: rawInput.targetWebhookUrl,
      deliveryGuarantee: rawInput.deliveryGuarantee,
      partitionKey: rawInput.partitionKey,
      cursorSequence: rawInput.cursorSequence,
      eventPayload: rawInput.eventPayload,
      signingSecret: deps.getSigningSecret(),
      auditChecksum: latestAuditChecksum,
    });

    const payloadState: F13PayloadState = {
      ...(rawInput.queueDelivery && route && deps.queue
        ? {
            delivery: {
              subscriptionId: route.id,
              envelope: signedOutbox.envelope,
              seal: sealDelivery(deps.queue.key, route, signedOutbox.envelope, rawInput.maxAttempts),
            },
            nextAttemptAt: 0,
          }
        : {}),
      workflowId: rawInput.workflowId,
      sourceEventType: rawInput.sourceEventType,
      targetWebhookUrl: rawInput.targetWebhookUrl,
      deliveryGuarantee: rawInput.deliveryGuarantee,
      partitionKey: rawInput.partitionKey,
      maxAttempts: rawInput.maxAttempts,
      eventPayload: rawInput.eventPayload,
      cursorSequence: rawInput.cursorSequence,
      attemptCount: 0,
      deliverySignatureHex: signedOutbox.deliverySignatureHex,
      partitionCursorHash: signedOutbox.partitionCursorHash,
      auditChain,
      latestEvent: signedOutbox.envelope,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'ENQUEUED',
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
          message: 'Idempotency-Key was already used with a different CloudEvents outbox payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F13PayloadState>;

      return {
        ok: true,
        status: persisted.outcome === 'CREATED' ? 201 : 200,
        data: {
          record: persisted.record,
          replayed: persisted.outcome === 'REPLAYED',
          event: persistedPayload.latestEvent ?? signedOutbox.envelope,
        },
        latencyMs: measureServerLatencyMs(startMark),
      };
    } catch (error) {
      resilience.recordTenantFailure(principal.tenantId);
      throw error;
    }
  };

  const getOutboxItem = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F13ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'CloudEvents outbox item not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F13PayloadState>;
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

  const listOutboxItems = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F13ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateOutboxItem = async (
    principal: ProdPrincipal,
    id: string,
    input: F13UpdateInput,
  ): Promise<
    F13ServiceResult<{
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
        message: 'CloudEvents outbox item not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F13PayloadState;
    const replay = existing.status === 'DEAD_LETTERED';
    if (existing.status !== 'ENQUEUED' && !replay) {
      return {
        ok: false,
        status: 409,
        code: 'DELIVERY_LOCKED',
        message: 'Only queued or dead-lettered events can be updated.',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;
    const nextAttemptCount = replay ? 0 : prevPayload.attemptCount;
    const nextLastHttpStatus = replay ? undefined : prevPayload.lastHttpStatus;

    const event = createCloudEvent({
      type: F13_EVENT_TYPE,
      source: '/api/v2/documenso/cloudevents-bridge',
      subject: existing.id,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        workflowId: prevPayload.workflowId,
        fromStatus: existing.status,
        toStatus: input.status,
        attemptCount: nextAttemptCount,
        lastHttpStatus: nextLastHttpStatus,
        version: input.expectedVersion + 1,
        partitionCursorHash: prevPayload.partitionCursorHash,
        deliverySignatureHex: prevPayload.deliverySignatureHex,
        auditChecksum: nextAuditChecksum,
      },
    });

    const nextPayload: F13PayloadState = {
      ...prevPayload,
      ...(replay ? { nextAttemptAt: 0, replayCount: (prevPayload.replayCount ?? 0) + 1 } : {}),
      attemptCount: nextAttemptCount,
      lastHttpStatus: nextLastHttpStatus,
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
            ? 'Optimistic lock version mismatch; refresh the outbox item and retry'
            : 'CloudEvents outbox item not found',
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

  const deleteOutboxItem = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F13ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'CloudEvents outbox item not found or already deleted',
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

  const formatSseForOutboxItem = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F13ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getOutboxItem(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F13PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F13_EVENT_TYPE,
        source: '/api/v2/documenso/cloudevents-bridge',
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
    createOutboxItem,
    getOutboxItem,
    listOutboxItems,
    updateOutboxItem,
    deleteOutboxItem,
    formatSseForOutboxItem,
  };
};
