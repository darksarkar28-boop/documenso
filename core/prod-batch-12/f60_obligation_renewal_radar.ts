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

export const F60_FEATURE_CODE = 'R33-F60';
export const F60_EVENT_TYPE = 'com.signet.r33.post_sign_obligation_renewal_radar.v1';

export const f60ObligationSchema = z.object({
  obligationId: z.string().min(1).max(64),
  kind: z.enum(['AUTO_RENEWAL', 'SLA_MILESTONE', 'PAYMENT_DUE', 'INSURANCE_EXPIRY', 'AUDIT_NOTICE']),
  dueDateIso: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  noticeWindowDays: z.number().int().min(1).max(365),
  ownerEmail: z.string().email(),
});

export const f60CreateSchema = z.object({
  envelopeId: z.string().min(2).max(128),
  obligations: z.array(f60ObligationSchema).min(1).max(50),
  referenceDateIso: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
});

export const f60UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['TRACKING', 'RENEWAL_ALERTED', 'ACKNOWLEDGED', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F60CreateInput = z.infer<typeof f60CreateSchema>;
export type F60UpdateInput = z.infer<typeof f60UpdateSchema>;

export type F60AlertItem = {
  obligationId: string;
  kind: z.infer<typeof f60ObligationSchema>['kind'];
  dueDateIso: string;
  daysRemaining: number;
  alertTriggered: boolean;
  ownerEmail: string;
};

export type F60PayloadState = {
  envelopeId: string;
  evaluatedAtIso: string;
  alerts: F60AlertItem[];
  triggeredAlertCount: number;
  radarDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F60ServiceResult<TData> =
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

export const evaluateObligationRenewalRadar = (
  obligations: readonly z.infer<typeof f60ObligationSchema>[],
  referenceDateIso: string,
): { alerts: F60AlertItem[]; triggeredAlertCount: number; initialStatus: 'TRACKING' | 'RENEWAL_ALERTED' } => {
  const refMs = Date.parse(`${referenceDateIso}T00:00:00Z`);
  const alerts: F60AlertItem[] = obligations.map((item) => {
    const dueMs = Date.parse(`${item.dueDateIso}T00:00:00Z`);
    const daysRemaining = Math.ceil((dueMs - refMs) / 86_400_000);
    const alertTriggered = daysRemaining <= item.noticeWindowDays;
    return {
      obligationId: item.obligationId,
      kind: item.kind,
      dueDateIso: item.dueDateIso,
      daysRemaining,
      alertTriggered,
      ownerEmail: item.ownerEmail,
    };
  });

  const triggeredAlertCount = alerts.filter((a) => a.alertTriggered).length;
  return {
    alerts,
    triggeredAlertCount,
    initialStatus: triggeredAlertCount > 0 ? 'RENEWAL_ALERTED' : 'TRACKING',
  };
};

export const createF60ObligationRadarService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createRadar = async (
    principal: ProdPrincipal,
    rawInput: F60CreateInput,
    idempotencyKey: string,
  ): Promise<
    F60ServiceResult<{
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
        message: 'Post-sign obligation & renewal radar is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for obligation renewal radar',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const evaluatedAtIso = rawInput.referenceDateIso ?? new Date().toISOString().slice(0, 10);
    const evaluated = evaluateObligationRenewalRadar(rawInput.obligations, evaluatedAtIso);

    const requestHash = computePayloadHash({
      envelopeId: rawInput.envelopeId,
      obligations: rawInput.obligations,
      evaluatedAtIso,
    });

    const radarDigestHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.envelopeId}:${evaluatedAtIso}:${evaluated.triggeredAlertCount}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: evaluated.initialStatus,
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F60_EVENT_TYPE,
      source: '/api/v2/documenso/obligation-renewal-radar',
      subject: rawInput.envelopeId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        envelopeId: rawInput.envelopeId,
        obligationCount: evaluated.alerts.length,
        triggeredAlertCount: evaluated.triggeredAlertCount,
        radarDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F60PayloadState = {
      envelopeId: rawInput.envelopeId,
      evaluatedAtIso,
      alerts: evaluated.alerts,
      triggeredAlertCount: evaluated.triggeredAlertCount,
      radarDigestHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: evaluated.initialStatus,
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
          message: 'Idempotency-Key was already used with a different obligation radar payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F60PayloadState>;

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

  const getRadar = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F60ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Obligation renewal radar not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F60PayloadState>;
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

  const listRadars = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F60ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateRadar = async (
    principal: ProdPrincipal,
    id: string,
    input: F60UpdateInput,
  ): Promise<
    F60ServiceResult<{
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
        message: 'Obligation renewal radar not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F60PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F60_EVENT_TYPE,
      source: '/api/v2/documenso/obligation-renewal-radar',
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

    const nextPayload: F60PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the obligation radar and retry'
            : 'Obligation renewal radar not found',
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

  const deleteRadar = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F60ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Obligation renewal radar not found or already deleted',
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

  const formatSseForRadar = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F60ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getRadar(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F60PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F60_EVENT_TYPE,
        source: '/api/v2/documenso/obligation-renewal-radar',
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
    createRadar,
    getRadar,
    listRadars,
    updateRadar,
    deleteRadar,
    formatSseForRadar,
  };
};
