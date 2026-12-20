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

export const F23_FEATURE_CODE = 'R33-F23';
export const F23_EVENT_TYPE = 'com.signet.r33.r37_embedded_analytics_executive_dashboards.v1';

export const f23CreateSchema = z.object({
  dashboardId: z.string().min(1).max(128),
  scheduleCron: z.string().min(5).max(64).default('0 9 * * 1'),
  embedTtlSeconds: z.number().int().min(60).max(900).default(300),
  allowedMetrics: z.array(z.string().min(1).max(64)).min(1).max(20),
  widgetRenderLatencyMs: z.number().nonnegative().default(110),
});

export const f23UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['ACTIVE', 'PAUSED', 'TOKEN_ROTATED', 'ARCHIVED']),
  scheduleCron: z.string().min(5).max(64).optional(),
  note: z.string().max(512).optional(),
});

export type F23CreateInput = z.infer<typeof f23CreateSchema>;
export type F23UpdateInput = z.infer<typeof f23UpdateSchema>;

export type F23EmbedJwtClaims = {
  iss: 'documenso-bi-embed';
  sub: string;
  tenantId: string;
  dashboardId: string;
  metrics: string[];
  iat: number;
  exp: number;
};

export type F23PayloadState = {
  dashboardId: string;
  scheduleCron: string;
  embedTtlSeconds: number;
  allowedMetrics: string[];
  embedJwt: string;
  embedExpiresAtIso: string;
  widgetRenderLatencyMs: number;
  withinSla: boolean;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F23ServiceResult<TData> =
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

const toBase64Url = (input: string): string => {
  return Buffer.from(input, 'utf8').toString('base64url');
};

export const mintShortLivedEmbedJwt = (claims: F23EmbedJwtClaims, signingSecret: string): string => {
  const headerSegment = toBase64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payloadSegment = toBase64Url(JSON.stringify(claims));
  const signingInput = `${headerSegment}.${payloadSegment}`;
  const sigHex = hmacSha256Hex(signingInput, signingSecret);

  return `${signingInput}.${sigHex}`;
};

export const verifyShortLivedEmbedJwt = (
  token: string,
  signingSecret: string,
  nowUnixSec: number = Math.floor(Date.now() / 1000),
): { valid: true; claims: F23EmbedJwtClaims } | { valid: false; reason: string } => {
  const parts = token.split('.');
  if (parts.length !== 3) {
    return { valid: false, reason: 'MALFORMED_TOKEN' };
  }

  const [headerSegment, payloadSegment, providedSigHex] = parts;
  if (!headerSegment || !payloadSegment || !providedSigHex) {
    return { valid: false, reason: 'MALFORMED_TOKEN' };
  }

  const signingInput = `${headerSegment}.${payloadSegment}`;
  if (!verifyHmacSha256Hex(signingInput, signingSecret, providedSigHex)) {
    return { valid: false, reason: 'INVALID_SIGNATURE' };
  }

  try {
    const claims = JSON.parse(Buffer.from(payloadSegment, 'base64url').toString('utf8')) as F23EmbedJwtClaims;
    if (typeof claims.exp !== 'number' || claims.exp <= nowUnixSec) {
      return { valid: false, reason: 'TOKEN_EXPIRED' };
    }

    return { valid: true, claims };
  } catch {
    return { valid: false, reason: 'INVALID_PAYLOAD' };
  }
};

export const createF23EmbeddedAnalyticsService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createReportSchedule = async (
    principal: ProdPrincipal,
    rawInput: F23CreateInput,
    idempotencyKey: string,
  ): Promise<
    F23ServiceResult<{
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
        message: 'Embedded analytics service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for embedded analytics',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const nowUnixSec = Math.floor(Date.now() / 1000);
    const expUnixSec = nowUnixSec + rawInput.embedTtlSeconds;
    const sortedMetrics = Array.from(new Set(rawInput.allowedMetrics)).sort();
    const embedJwt = mintShortLivedEmbedJwt(
      {
        iss: 'documenso-bi-embed',
        sub: principal.actorId,
        tenantId: principal.tenantId,
        dashboardId: rawInput.dashboardId,
        metrics: sortedMetrics,
        iat: nowUnixSec,
        exp: expUnixSec,
      },
      deps.getSigningSecret(),
    );

    const withinSla = rawInput.widgetRenderLatencyMs < 250;
    const requestHash = computePayloadHash({
      dashboardId: rawInput.dashboardId,
      scheduleCron: rawInput.scheduleCron,
      embedTtlSeconds: rawInput.embedTtlSeconds,
      allowedMetrics: sortedMetrics,
    });

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'ACTIVE',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F23_EVENT_TYPE,
      source: '/api/v2/documenso/embedded-analytics',
      subject: rawInput.dashboardId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        dashboardId: rawInput.dashboardId,
        embedTtlSeconds: rawInput.embedTtlSeconds,
        withinSla,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F23PayloadState = {
      dashboardId: rawInput.dashboardId,
      scheduleCron: rawInput.scheduleCron,
      embedTtlSeconds: rawInput.embedTtlSeconds,
      allowedMetrics: sortedMetrics,
      embedJwt,
      embedExpiresAtIso: new Date(expUnixSec * 1000).toISOString(),
      widgetRenderLatencyMs: rawInput.widgetRenderLatencyMs,
      withinSla,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'ACTIVE',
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
          message: 'Idempotency-Key was already used with a different embedded analytics payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F23PayloadState>;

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

  const getReportSchedule = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F23ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Embedded analytics schedule not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F23PayloadState>;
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

  const listReportSchedules = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F23ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateReportSchedule = async (
    principal: ProdPrincipal,
    id: string,
    input: F23UpdateInput,
  ): Promise<
    F23ServiceResult<{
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
        message: 'Embedded analytics schedule not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F23PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F23_EVENT_TYPE,
      source: '/api/v2/documenso/embedded-analytics',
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

    const nextPayload: F23PayloadState = {
      ...prevPayload,
      scheduleCron: input.scheduleCron ?? prevPayload.scheduleCron,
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
            ? 'Optimistic lock version mismatch; refresh the schedule and retry'
            : 'Embedded analytics schedule not found',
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

  const deleteReportSchedule = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F23ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Embedded analytics schedule not found or already deleted',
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

  const formatSseForReportSchedule = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F23ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getReportSchedule(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F23PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F23_EVENT_TYPE,
        source: '/api/v2/documenso/embedded-analytics',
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
    createReportSchedule,
    getReportSchedule,
    listReportSchedules,
    updateReportSchedule,
    deleteReportSchedule,
    formatSseForReportSchedule,
  };
};
