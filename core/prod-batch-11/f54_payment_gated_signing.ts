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

export const F54_FEATURE_CODE = 'R33-F54';
export const F54_EVENT_TYPE = 'com.signet.r33.payment_gated_signing_stripe_upi.v1';

export const f54CreateSchema = z.object({
  envelopeId: z.string().min(2).max(128),
  rail: z.enum(['STRIPE_CARD', 'ACH', 'UPI_INTENT']),
  amountMinorUnits: z.number().int().positive(),
  currency: z.string().length(3),
  checkoutSessionToken: z.string().min(4).max(128),
  paymentStatus: z.enum(['PAID', 'PENDING', 'FAILED']),
});

export const f54UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['PAID_AND_SEALED', 'SEAL_HELD_PAYMENT_PENDING', 'REFUNDED', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F54CreateInput = z.infer<typeof f54CreateSchema>;
export type F54UpdateInput = z.infer<typeof f54UpdateSchema>;

export type F54PayloadState = {
  envelopeId: string;
  rail: F54CreateInput['rail'];
  amountMinorUnits: number;
  currency: string;
  paymentStatus: F54CreateInput['paymentStatus'];
  sealReleased: boolean;
  pciSaqACompliant: true;
  receiptDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F54ServiceResult<TData> =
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

export const validatePciSaqAPaymentGate = (
  checkoutSessionToken: string,
  paymentStatus: F54CreateInput['paymentStatus'],
):
  | {
      ok: true;
      initialStatus: 'PAID_AND_SEALED' | 'SEAL_HELD_PAYMENT_PENDING';
      sealReleased: boolean;
    }
  | {
      ok: false;
      code: 'PCI_SAQ_A_RAW_PAN_REJECTED';
      message: string;
    } => {
  if (/\b\d{13,19}\b/.test(checkoutSessionToken)) {
    return {
      ok: false,
      code: 'PCI_SAQ_A_RAW_PAN_REJECTED',
      message: 'Raw PAN/card digits are strictly forbidden under PCI SAQ-A; pass a hosted provider checkout token only',
    };
  }

  return {
    ok: true,
    initialStatus: paymentStatus === 'PAID' ? 'PAID_AND_SEALED' : 'SEAL_HELD_PAYMENT_PENDING',
    sealReleased: paymentStatus === 'PAID',
  };
};

export const createF54PaymentGatedSigningService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createPaymentGate = async (
    principal: ProdPrincipal,
    rawInput: F54CreateInput,
    idempotencyKey: string,
  ): Promise<
    F54ServiceResult<{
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
        message: 'Payment-gated signing is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for payment-gated signing',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const gateCheck = validatePciSaqAPaymentGate(rawInput.checkoutSessionToken, rawInput.paymentStatus);
    if (!gateCheck.ok) {
      return {
        ok: false,
        status: 400,
        code: gateCheck.code,
        message: gateCheck.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const currency = rawInput.currency.toUpperCase();
    const requestHash = computePayloadHash({
      envelopeId: rawInput.envelopeId,
      rail: rawInput.rail,
      amountMinorUnits: rawInput.amountMinorUnits,
      currency,
      checkoutSessionToken: rawInput.checkoutSessionToken,
      paymentStatus: rawInput.paymentStatus,
    });

    const receiptDigestHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.envelopeId}:${rawInput.rail}:${rawInput.amountMinorUnits}:${currency}:${rawInput.paymentStatus}:${requestHash}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: gateCheck.initialStatus,
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F54_EVENT_TYPE,
      source: '/api/v2/documenso/payment-gated-signing',
      subject: `${rawInput.envelopeId}:${rawInput.rail}`,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        envelopeId: rawInput.envelopeId,
        rail: rawInput.rail,
        amountMinorUnits: rawInput.amountMinorUnits,
        currency,
        paymentStatus: rawInput.paymentStatus,
        sealReleased: gateCheck.sealReleased,
        receiptDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F54PayloadState = {
      envelopeId: rawInput.envelopeId,
      rail: rawInput.rail,
      amountMinorUnits: rawInput.amountMinorUnits,
      currency,
      paymentStatus: rawInput.paymentStatus,
      sealReleased: gateCheck.sealReleased,
      pciSaqACompliant: true,
      receiptDigestHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: gateCheck.initialStatus,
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
          message: 'Idempotency-Key was already used with a different payment gate payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F54PayloadState>;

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

  const getPaymentGate = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F54ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Payment gate not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F54PayloadState>;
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

  const listPaymentGates = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F54ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updatePaymentGate = async (
    principal: ProdPrincipal,
    id: string,
    input: F54UpdateInput,
  ): Promise<
    F54ServiceResult<{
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
        message: 'Payment gate not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F54PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;
    const nextSealReleased = input.status === 'PAID_AND_SEALED';

    const event = createCloudEvent({
      type: F54_EVENT_TYPE,
      source: '/api/v2/documenso/payment-gated-signing',
      subject: existing.id,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        fromStatus: existing.status,
        toStatus: input.status,
        sealReleased: nextSealReleased,
        version: input.expectedVersion + 1,
        auditChecksum: nextAuditChecksum,
      },
    });

    const nextPayload: F54PayloadState = {
      ...prevPayload,
      sealReleased: nextSealReleased,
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
            ? 'Optimistic lock version mismatch; refresh the payment gate and retry'
            : 'Payment gate not found',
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

  const deletePaymentGate = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F54ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Payment gate not found or already deleted',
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

  const formatSseForPaymentGate = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F54ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getPaymentGate(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F54PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F54_EVENT_TYPE,
        source: '/api/v2/documenso/payment-gated-signing',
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
    createPaymentGate,
    getPaymentGate,
    listPaymentGates,
    updatePaymentGate,
    deletePaymentGate,
    formatSseForPaymentGate,
  };
};
