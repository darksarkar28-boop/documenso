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

export const F20_FEATURE_CODE = 'R33-F20';
export const F20_EVENT_TYPE = 'com.signet.r33.stripe_usage_metering_self_serve_billing.v1';

export const f20UsageEventSchema = z.object({
  meterKey: z.enum(['envelopes_sent', 'api_calls', 'qes_seals', 'ai_reviews']),
  units: z.number().int().nonnegative(),
});

export const f20CreateSchema = z.object({
  planTier: z.enum(['FREE', 'PRO', 'TEAM', 'ENTERPRISE']),
  billingPeriodIsoMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  includedUnits: z.number().int().positive(),
  overageUnitPriceCents: z.number().int().nonnegative().default(15),
  stripeCustomerId: z.string().min(1).max(128),
  stripeEventId: z.string().min(1).max(128).optional(),
  stripeWebhookSignatureHex: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  usageEvents: z.array(f20UsageEventSchema).min(1).max(100),
});

export const f20UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['ACTIVE', 'OVERAGE_WARN', 'OVERAGE_BILLED', 'PAST_DUE', 'CANCELED']),
  note: z.string().max(512).optional(),
});

export type F20CreateInput = z.infer<typeof f20CreateSchema>;
export type F20UpdateInput = z.infer<typeof f20UpdateSchema>;

export type F20MeterAggregation = {
  totalUnits: number;
  byMeter: Record<string, number>;
  overageUnits: number;
  estimatedOverageCents: number;
  quotaUtilizationPct: number;
  entitlementAllowed: boolean;
};

export type F20PayloadState = {
  planTier: F20CreateInput['planTier'];
  billingPeriodIsoMonth: string;
  includedUnits: number;
  overageUnitPriceCents: number;
  stripeCustomerId: string;
  stripeSignatureVerified: boolean;
  aggregation: F20MeterAggregation;
  entitlementAttestationHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F20ServiceResult<TData> =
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

export const buildStripeBillingSignatureMessage = (
  tenantId: string,
  stripeCustomerId: string,
  stripeEventId: string,
  billingPeriodIsoMonth: string,
): string => {
  return `${tenantId}:${stripeCustomerId}:${stripeEventId}:${billingPeriodIsoMonth}`;
};

export const aggregateWindowedUsage = (
  usageEvents: readonly z.infer<typeof f20UsageEventSchema>[],
  includedUnits: number,
  overageUnitPriceCents: number,
  planTier: F20CreateInput['planTier'],
): F20MeterAggregation => {
  const byMeter: Record<string, number> = {};
  let totalUnits = 0;

  for (const ev of usageEvents) {
    byMeter[ev.meterKey] = (byMeter[ev.meterKey] ?? 0) + ev.units;
    totalUnits += ev.units;
  }

  const overageUnits = Math.max(0, totalUnits - includedUnits);
  const estimatedOverageCents = overageUnits * overageUnitPriceCents;
  const quotaUtilizationPct = Number(((totalUnits / includedUnits) * 100).toFixed(2));
  const entitlementAllowed = planTier === 'FREE' ? totalUnits <= includedUnits : true;

  return {
    totalUnits,
    byMeter,
    overageUnits,
    estimatedOverageCents,
    quotaUtilizationPct,
    entitlementAllowed,
  };
};

export const createF20BillingEntitlementsService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createEntitlement = async (
    principal: ProdPrincipal,
    rawInput: F20CreateInput,
    idempotencyKey: string,
  ): Promise<
    F20ServiceResult<{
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
        message: 'Billing metering service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for billing entitlements',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    let stripeSignatureVerified = false;
    if (rawInput.stripeWebhookSignatureHex) {
      const eventId = rawInput.stripeEventId ?? '';
      const msg = buildStripeBillingSignatureMessage(
        principal.tenantId,
        rawInput.stripeCustomerId,
        eventId,
        rawInput.billingPeriodIsoMonth,
      );
      stripeSignatureVerified = verifyHmacSha256Hex(msg, deps.getSigningSecret(), rawInput.stripeWebhookSignatureHex);
      if (!stripeSignatureVerified) {
        return {
          ok: false,
          status: 403,
          code: 'INVALID_STRIPE_SIGNATURE',
          message: 'Stripe webhook HMAC-SHA256 signature verification failed',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }
    }

    const aggregation = aggregateWindowedUsage(
      rawInput.usageEvents,
      rawInput.includedUnits,
      rawInput.overageUnitPriceCents,
      rawInput.planTier,
    );

    const status = aggregation.overageUnits > 0 ? 'OVERAGE_WARN' : 'ACTIVE';
    const requestHash = computePayloadHash(rawInput);
    const entitlementAttestationHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.stripeCustomerId}:${rawInput.billingPeriodIsoMonth}:${aggregation.totalUnits}:${requestHash}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: status,
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F20_EVENT_TYPE,
      source: '/api/v2/documenso/billing-entitlements',
      subject: rawInput.stripeCustomerId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        planTier: rawInput.planTier,
        totalUnits: aggregation.totalUnits,
        overageUnits: aggregation.overageUnits,
        estimatedOverageCents: aggregation.estimatedOverageCents,
        stripeSignatureVerified,
        entitlementAttestationHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F20PayloadState = {
      planTier: rawInput.planTier,
      billingPeriodIsoMonth: rawInput.billingPeriodIsoMonth,
      includedUnits: rawInput.includedUnits,
      overageUnitPriceCents: rawInput.overageUnitPriceCents,
      stripeCustomerId: rawInput.stripeCustomerId,
      stripeSignatureVerified,
      aggregation,
      entitlementAttestationHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status,
        payloadJson: payloadState as unknown as Record<string, unknown>,
        auditChecksum: latestAuditChecksum,
        unitsConsumed: Math.max(1, aggregation.totalUnits),
      });

      resilience.recordTenantSuccess(principal.tenantId);

      if (persisted.outcome === 'CONFLICT') {
        return {
          ok: false,
          status: 409,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'Idempotency-Key was already used with a different billing metering payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F20PayloadState>;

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

  const getEntitlement = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F20ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Billing entitlement record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F20PayloadState>;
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

  const listEntitlements = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F20ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateEntitlement = async (
    principal: ProdPrincipal,
    id: string,
    input: F20UpdateInput,
  ): Promise<
    F20ServiceResult<{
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
        message: 'Billing entitlement record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F20PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F20_EVENT_TYPE,
      source: '/api/v2/documenso/billing-entitlements',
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

    const nextPayload: F20PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the entitlement and retry'
            : 'Billing entitlement record not found',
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

  const deleteEntitlement = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F20ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Billing entitlement record not found or already deleted',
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

  const formatSseForEntitlement = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F20ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getEntitlement(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F20PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F20_EVENT_TYPE,
        source: '/api/v2/documenso/billing-entitlements',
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
    createEntitlement,
    getEntitlement,
    listEntitlements,
    updateEntitlement,
    deleteEntitlement,
    formatSseForEntitlement,
  };
};
