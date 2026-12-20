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

export const F38_FEATURE_CODE = 'R33-F38';
export const F38_EVENT_TYPE = 'com.signet.r33.standalone_web_app_documenso.v1';

export const f38RouteKeySchema = z.enum(['envelopes', 'templates', 'sign', 'verify', 'compliance', 'embed']);

export const f38CreateSchema = z.object({
  workspaceSlug: z
    .string()
    .min(2)
    .max(64)
    .regex(/^[a-z0-9-]+$/),
  activeRoute: f38RouteKeySchema.default('envelopes'),
  onboardingStepsCompleted: z.array(z.string().min(1).max(64)).max(12).default([]),
  themeMode: z.enum(['light', 'dark', 'system']).default('system'),
  lcpMs: z.number().nonnegative().default(780),
  clsScore: z.number().nonnegative().default(0.02),
  inpMs: z.number().nonnegative().default(55),
});

export const f38UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['ACTIVE', 'ONBOARDING', 'DEGRADED', 'SIGNED_OUT']),
  activeRoute: f38RouteKeySchema.optional(),
  note: z.string().max(512).optional(),
});

export type F38CreateInput = z.infer<typeof f38CreateSchema>;
export type F38UpdateInput = z.infer<typeof f38UpdateSchema>;

export type F38PayloadState = {
  workspaceSlug: string;
  activeRoute: F38CreateInput['activeRoute'];
  onboardingStepsCompleted: string[];
  themeMode: F38CreateInput['themeMode'];
  lcpMs: number;
  clsScore: number;
  inpMs: number;
  coreWebVitalsPass: boolean;
  standaloneMode: true;
  sessionAttestationHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F38ServiceResult<TData> =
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

export const evaluateCoreWebVitals = (metrics: {
  lcpMs: number;
  clsScore: number;
  inpMs: number;
}): { pass: boolean; lcpOk: boolean; clsOk: boolean; inpOk: boolean } => {
  const lcpOk = metrics.lcpMs < 1200;
  const clsOk = metrics.clsScore < 0.05;
  const inpOk = metrics.inpMs < 100;

  return {
    pass: lcpOk && clsOk && inpOk,
    lcpOk,
    clsOk,
    inpOk,
  };
};

export const createF38WebAppService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createWorkspaceSession = async (
    principal: ProdPrincipal,
    rawInput: F38CreateInput,
    idempotencyKey: string,
  ): Promise<
    F38ServiceResult<{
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
        message: 'Standalone web workspace bootstrap is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for web workspace sessions',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const vitals = evaluateCoreWebVitals({
      lcpMs: rawInput.lcpMs,
      clsScore: rawInput.clsScore,
      inpMs: rawInput.inpMs,
    });

    const dedupedSteps = Array.from(new Set(rawInput.onboardingStepsCompleted)).sort();
    const requestHash = computePayloadHash({
      workspaceSlug: rawInput.workspaceSlug,
      activeRoute: rawInput.activeRoute,
      onboardingStepsCompleted: dedupedSteps,
      themeMode: rawInput.themeMode,
    });

    const sessionAttestationHex = hmacSha256Hex(
      `${principal.tenantId}:${principal.actorId}:${rawInput.workspaceSlug}:${requestHash}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'ACTIVE',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F38_EVENT_TYPE,
      source: '/api/v2/documenso/web-app',
      subject: `${rawInput.workspaceSlug}:${rawInput.activeRoute}`,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        workspaceSlug: rawInput.workspaceSlug,
        activeRoute: rawInput.activeRoute,
        coreWebVitalsPass: vitals.pass,
        standaloneMode: true,
        sessionAttestationHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F38PayloadState = {
      workspaceSlug: rawInput.workspaceSlug,
      activeRoute: rawInput.activeRoute,
      onboardingStepsCompleted: dedupedSteps,
      themeMode: rawInput.themeMode,
      lcpMs: rawInput.lcpMs,
      clsScore: rawInput.clsScore,
      inpMs: rawInput.inpMs,
      coreWebVitalsPass: vitals.pass,
      standaloneMode: true,
      sessionAttestationHex,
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
          message: 'Idempotency-Key was already used with a different web workspace session payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F38PayloadState>;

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

  const getWorkspaceSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F38ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Web workspace session not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F38PayloadState>;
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

  const listWorkspaceSessions = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F38ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateWorkspaceSession = async (
    principal: ProdPrincipal,
    id: string,
    input: F38UpdateInput,
  ): Promise<
    F38ServiceResult<{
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
        message: 'Web workspace session not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F38PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F38_EVENT_TYPE,
      source: '/api/v2/documenso/web-app',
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

    const nextPayload: F38PayloadState = {
      ...prevPayload,
      activeRoute: input.activeRoute ?? prevPayload.activeRoute,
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
            ? 'Optimistic lock version mismatch; refresh the web session and retry'
            : 'Web workspace session not found',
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

  const deleteWorkspaceSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F38ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Web workspace session not found or already deleted',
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

  const formatSseForWorkspaceSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F38ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getWorkspaceSession(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F38PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F38_EVENT_TYPE,
        source: '/api/v2/documenso/web-app',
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
    createWorkspaceSession,
    getWorkspaceSession,
    listWorkspaceSessions,
    updateWorkspaceSession,
    deleteWorkspaceSession,
    formatSseForWorkspaceSession,
  };
};
