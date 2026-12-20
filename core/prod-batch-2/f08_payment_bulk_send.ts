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
  measureServerLatencyMs,
  verifyAuditChain,
  verifyHmacSha256Hex,
} from '../prod-batch-1/shared_primitives';
import type { ProdPrincipal } from '../prod-foundation/prod_auth_guard';

export const F08_FEATURE_CODE = 'R33-F08';
export const F08_EVENT_TYPE = 'com.signet.r33.payment_gated_bulk_send_envelopes.v1';

export const f08RecipientSchema = z.object({
  email: z.string().email(),
  name: z.string().min(1).max(160),
  externalId: z.string().min(1).max(128).optional(),
});

export const f08PaymentGateSchema = z.object({
  required: z.boolean(),
  provider: z.enum(['stripe', 'upi', 'razorpay', 'none']),
  amountCents: z.number().int().nonnegative(),
  currency: z.string().regex(/^[A-Z]{3}$/i, 'currency must be a 3-letter ISO code'),
  paymentReceiptId: z.string().min(1).max(128).optional(),
  receiptSignatureHex: z
    .string()
    .regex(/^[a-f0-9]{64}$/i, 'receiptSignatureHex must be a 64-char hex HMAC-SHA256 digest')
    .optional(),
});

export const f08IsolateQuotaSchema = z.object({
  maxCpuMs: z.number().int().min(10).max(5000),
  maxMemoryMb: z.number().int().min(16).max(512),
  chunkSize: z.number().int().min(1).max(100),
});

export const f08CreateSchema = z.object({
  templateId: z.string().min(1).max(128),
  campaignName: z.string().min(1).max(160),
  paymentGate: f08PaymentGateSchema,
  isolateQuota: f08IsolateQuotaSchema,
  recipients: z.array(f08RecipientSchema).min(1).max(500),
});

export const f08UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['QUEUED', 'PAYMENT_VERIFIED', 'DISPATCHING', 'COMPLETED', 'CANCELLED']),
  paymentReceiptId: z.string().min(1).max(128).optional(),
  receiptSignatureHex: z
    .string()
    .regex(/^[a-f0-9]{64}$/i, 'receiptSignatureHex must be a 64-char hex HMAC-SHA256 digest')
    .optional(),
  completedCount: z.number().int().nonnegative().optional(),
});

export type F08RecipientInput = z.infer<typeof f08RecipientSchema>;
export type F08PaymentGateInput = z.infer<typeof f08PaymentGateSchema>;
export type F08IsolateQuotaInput = z.infer<typeof f08IsolateQuotaSchema>;
export type F08CreateInput = z.infer<typeof f08CreateSchema>;
export type F08UpdateInput = z.infer<typeof f08UpdateSchema>;

export type F08BatchStatus =
  | 'AWAITING_PAYMENT'
  | 'QUEUED'
  | 'PAYMENT_VERIFIED'
  | 'DISPATCHING'
  | 'COMPLETED'
  | 'CANCELLED';

export type F08PartitionedChunk = {
  chunkIndex: number;
  recipients: F08RecipientInput[];
};

export type F08PartitionResult = {
  deduplicatedRecipients: F08RecipientInput[];
  duplicateCount: number;
  chunks: F08PartitionedChunk[];
};

export type F08PaymentVerificationResult =
  | {
      ok: true;
      initialStatus: 'QUEUED' | 'PAYMENT_VERIFIED' | 'AWAITING_PAYMENT';
      paymentVerified: boolean;
    }
  | {
      ok: false;
      status: 403;
      code: 'PAYMENT_RECEIPT_INVALID';
      message: string;
    };

export type F08PayloadState = {
  templateId: string;
  campaignName: string;
  paymentGate: F08PaymentGateInput;
  paymentVerified: boolean;
  isolateQuota: F08IsolateQuotaInput;
  totalRecipients: number;
  uniqueRecipients: number;
  duplicateCount: number;
  chunkCount: number;
  chunks: F08PartitionedChunk[];
  completedCount: number;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F08ServiceResult<TData> =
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

export const partitionBulkRecipients = (
  recipients: readonly F08RecipientInput[],
  chunkSize: number,
): F08PartitionResult => {
  const safeChunkSize = Math.max(1, Math.min(100, Math.floor(chunkSize)));
  const seenEmails = new Set<string>();
  const deduplicatedRecipients: F08RecipientInput[] = [];
  let duplicateCount = 0;

  for (const recipient of recipients) {
    const normalizedEmail = recipient.email.trim().toLowerCase();
    if (seenEmails.has(normalizedEmail)) {
      duplicateCount += 1;
      continue;
    }

    seenEmails.add(normalizedEmail);
    deduplicatedRecipients.push({
      email: normalizedEmail,
      name: recipient.name.trim(),
      ...(recipient.externalId !== undefined ? { externalId: recipient.externalId } : {}),
    });
  }

  const chunks: F08PartitionedChunk[] = [];
  for (let offset = 0; offset < deduplicatedRecipients.length; offset += safeChunkSize) {
    chunks.push({
      chunkIndex: chunks.length,
      recipients: deduplicatedRecipients.slice(offset, offset + safeChunkSize),
    });
  }

  return {
    deduplicatedRecipients,
    duplicateCount,
    chunks,
  };
};

export const buildPaymentReceiptSigningMessage = (
  paymentGate: Pick<F08PaymentGateInput, 'provider' | 'amountCents' | 'currency' | 'paymentReceiptId'>,
  tenantId: string,
  templateId: string,
): string => {
  return [
    tenantId,
    templateId,
    paymentGate.provider,
    String(paymentGate.amountCents),
    paymentGate.currency.toUpperCase(),
    paymentGate.paymentReceiptId ?? '',
  ].join(':');
};

export const verifyPaymentGateReceipt = (
  paymentGate: F08PaymentGateInput,
  tenantId: string,
  templateId: string,
  signingSecret: string,
): F08PaymentVerificationResult => {
  if (!paymentGate.required) {
    return {
      ok: true,
      initialStatus: 'QUEUED',
      paymentVerified: true,
    };
  }

  if (!paymentGate.receiptSignatureHex) {
    return {
      ok: true,
      initialStatus: 'AWAITING_PAYMENT',
      paymentVerified: false,
    };
  }

  if (!paymentGate.paymentReceiptId) {
    return {
      ok: false,
      status: 403,
      code: 'PAYMENT_RECEIPT_INVALID',
      message: 'Payment receipt signature requires a paymentReceiptId',
    };
  }

  const signingMessage = buildPaymentReceiptSigningMessage(paymentGate, tenantId, templateId);
  const valid = verifyHmacSha256Hex(signingMessage, signingSecret, paymentGate.receiptSignatureHex.toLowerCase());

  if (!valid) {
    return {
      ok: false,
      status: 403,
      code: 'PAYMENT_RECEIPT_INVALID',
      message: 'Payment receipt HMAC-SHA256 signature verification failed',
    };
  }

  return {
    ok: true,
    initialStatus: 'PAYMENT_VERIFIED',
    paymentVerified: true,
  };
};

export const createF08PaymentBulkSendService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createBatch = async (
    principal: ProdPrincipal,
    rawInput: F08CreateInput,
    idempotencyKey: string,
  ): Promise<
    F08ServiceResult<{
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
        message: 'Tenant payment-gated bulk-send pipeline is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for payment-gated bulk-send creation',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const normalizedPaymentGate: F08PaymentGateInput = {
      ...rawInput.paymentGate,
      currency: rawInput.paymentGate.currency.toUpperCase(),
      ...(rawInput.paymentGate.receiptSignatureHex !== undefined
        ? { receiptSignatureHex: rawInput.paymentGate.receiptSignatureHex.toLowerCase() }
        : {}),
    };

    const paymentCheck = verifyPaymentGateReceipt(
      normalizedPaymentGate,
      principal.tenantId,
      rawInput.templateId,
      deps.getSigningSecret(),
    );

    if (!paymentCheck.ok) {
      return {
        ok: false,
        status: paymentCheck.status,
        code: paymentCheck.code,
        message: paymentCheck.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const partitioned = partitionBulkRecipients(rawInput.recipients, rawInput.isolateQuota.chunkSize);
    const requestHash = computePayloadHash(rawInput);

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: paymentCheck.initialStatus,
      actorId: principal.actorId,
      payloadHash: requestHash,
    });

    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';
    const event = createCloudEvent({
      type: F08_EVENT_TYPE,
      source: '/api/v2/documenso/payment-bulk-send',
      subject: rawInput.templateId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        campaignName: rawInput.campaignName,
        status: paymentCheck.initialStatus,
        paymentRequired: normalizedPaymentGate.required,
        paymentVerified: paymentCheck.paymentVerified,
        totalRecipients: rawInput.recipients.length,
        uniqueRecipients: partitioned.deduplicatedRecipients.length,
        chunkCount: partitioned.chunks.length,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F08PayloadState = {
      templateId: rawInput.templateId,
      campaignName: rawInput.campaignName,
      paymentGate: normalizedPaymentGate,
      paymentVerified: paymentCheck.paymentVerified,
      isolateQuota: rawInput.isolateQuota,
      totalRecipients: rawInput.recipients.length,
      uniqueRecipients: partitioned.deduplicatedRecipients.length,
      duplicateCount: partitioned.duplicateCount,
      chunkCount: partitioned.chunks.length,
      chunks: partitioned.chunks,
      completedCount: 0,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: paymentCheck.initialStatus,
        payloadJson: payloadState as unknown as Record<string, unknown>,
        auditChecksum: latestAuditChecksum,
        unitsConsumed: rawInput.recipients.length,
      });

      resilience.recordTenantSuccess(principal.tenantId);

      if (persisted.outcome === 'CONFLICT') {
        return {
          ok: false,
          status: 409,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'Idempotency-Key was already used with a different request payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F08PayloadState>;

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

  const getBatch = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F08ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Payment-gated bulk-send batch not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F08PayloadState>;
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

  const listBatches = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F08ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateBatch = async (
    principal: ProdPrincipal,
    id: string,
    input: F08UpdateInput,
  ): Promise<
    F08ServiceResult<{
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
        message: 'Payment-gated bulk-send batch not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F08PayloadState;
    let nextPaymentGate = prevPayload.paymentGate;
    let nextPaymentVerified = prevPayload.paymentVerified;

    if (input.paymentReceiptId !== undefined || input.receiptSignatureHex !== undefined) {
      nextPaymentGate = {
        ...prevPayload.paymentGate,
        paymentReceiptId: input.paymentReceiptId ?? prevPayload.paymentGate.paymentReceiptId,
        receiptSignatureHex:
          input.receiptSignatureHex !== undefined
            ? input.receiptSignatureHex.toLowerCase()
            : prevPayload.paymentGate.receiptSignatureHex,
      };
    }

    if (prevPayload.paymentGate.required && input.receiptSignatureHex !== undefined) {
      const paymentCheck = verifyPaymentGateReceipt(
        nextPaymentGate,
        principal.tenantId,
        prevPayload.templateId,
        deps.getSigningSecret(),
      );

      if (!paymentCheck.ok) {
        return {
          ok: false,
          status: paymentCheck.status,
          code: paymentCheck.code,
          message: paymentCheck.message,
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      nextPaymentVerified = paymentCheck.paymentVerified;
    }

    if (prevPayload.paymentGate.required && input.status === 'PAYMENT_VERIFIED' && !nextPaymentVerified) {
      return {
        ok: false,
        status: 403,
        code: 'PAYMENT_RECEIPT_INVALID',
        message: 'Cannot mark batch PAYMENT_VERIFIED without a verified HMAC-SHA256 payment receipt',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const updateHash = computePayloadHash(input);
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: updateHash,
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;
    const nextCompletedCount = input.completedCount ?? prevPayload.completedCount;

    const event = createCloudEvent({
      type: F08_EVENT_TYPE,
      source: '/api/v2/documenso/payment-bulk-send',
      subject: existing.id,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        fromStatus: existing.status,
        toStatus: input.status,
        version: input.expectedVersion + 1,
        paymentVerified: nextPaymentVerified,
        completedCount: nextCompletedCount,
        auditChecksum: nextAuditChecksum,
      },
    });

    const nextPayload: F08PayloadState = {
      ...prevPayload,
      paymentGate: nextPaymentGate,
      paymentVerified: nextPaymentVerified,
      completedCount: nextCompletedCount,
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
            ? 'Optimistic lock version mismatch; refresh the batch and retry'
            : 'Payment-gated bulk-send batch not found',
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

  const deleteBatch = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F08ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Payment-gated bulk-send batch not found or already deleted',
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

  const formatSseForBatch = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F08ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getBatch(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F08PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F08_EVENT_TYPE,
        source: '/api/v2/documenso/payment-bulk-send',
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
    createBatch,
    getBatch,
    listBatches,
    updateBatch,
    deleteBatch,
    formatSseForBatch,
  };
};
