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

export const F70_FEATURE_CODE = 'R33-F70';
export const F70_EVENT_TYPE = 'com.signet.r33.r25_branded_mailer_smart_reminders.v1';

export const f70CreateSchema = z.object({
  brandName: z.string().min(2).max(128),
  senderDomain: z.string().min(4).max(128),
  dkimVerified: z.boolean(),
  spfVerified: z.boolean(),
  minReminderIntervalHours: z.number().int().min(1).max(720).default(24),
  maxRemindersPerEnvelope: z.number().int().min(1).max(50).default(5),
  quietHoursUtcStart: z.number().int().min(0).max(23).default(22),
});

export const f70UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['MAILER_ACTIVE', 'PAUSED', 'DOMAIN_SUSPENDED', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F70CreateInput = z.infer<typeof f70CreateSchema>;
export type F70UpdateInput = z.infer<typeof f70UpdateSchema>;

export type F70PayloadState = {
  brandName: string;
  senderDomain: string;
  dkimVerified: true;
  spfVerified: true;
  minReminderIntervalHours: number;
  maxRemindersPerEnvelope: number;
  quietHoursUtcStart: number;
  mailerProfileDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F70ServiceResult<TData> =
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

export const validateBrandedMailerPolicy = (input: {
  dkimVerified: boolean;
  spfVerified: boolean;
  minReminderIntervalHours: number;
  maxRemindersPerEnvelope: number;
}): { ok: true } | { ok: false; status: 400 | 403; code: string; message: string } => {
  if (!input.dkimVerified || !input.spfVerified) {
    return {
      ok: false,
      status: 403,
      code: 'SENDER_DOMAIN_AUTH_REQUIRED',
      message: 'Custom branded mailer requires both DKIM and SPF verification to prevent spoofing',
    };
  }

  if (input.minReminderIntervalHours < 24 || input.maxRemindersPerEnvelope > 10) {
    return {
      ok: false,
      status: 400,
      code: 'REMINDER_CADENCE_POLICY_VIOLATION',
      message: 'Smart reminders require minReminderIntervalHours >= 24 and maxRemindersPerEnvelope <= 10',
    };
  }

  return { ok: true };
};

export const createF70BrandedMailerService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createMailerProfile = async (
    principal: ProdPrincipal,
    rawInput: F70CreateInput,
    idempotencyKey: string,
  ): Promise<
    F70ServiceResult<{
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
        message: 'Branded mailer service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for branded mailer & reminders',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const policy = validateBrandedMailerPolicy(rawInput);
    if (!policy.ok) {
      return {
        ok: false,
        status: policy.status,
        code: policy.code,
        message: policy.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const requestHash = computePayloadHash(rawInput);
    const mailerProfileDigestHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.brandName}:${rawInput.senderDomain}:${rawInput.minReminderIntervalHours}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'MAILER_ACTIVE',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F70_EVENT_TYPE,
      source: '/api/v2/documenso/branded-mailer-reminders',
      subject: rawInput.senderDomain,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        brandName: rawInput.brandName,
        senderDomain: rawInput.senderDomain,
        mailerProfileDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F70PayloadState = {
      brandName: rawInput.brandName,
      senderDomain: rawInput.senderDomain,
      dkimVerified: true,
      spfVerified: true,
      minReminderIntervalHours: rawInput.minReminderIntervalHours,
      maxRemindersPerEnvelope: rawInput.maxRemindersPerEnvelope,
      quietHoursUtcStart: rawInput.quietHoursUtcStart,
      mailerProfileDigestHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'MAILER_ACTIVE',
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
          message: 'Idempotency-Key was already used with a different branded mailer payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F70PayloadState>;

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

  const getMailerProfile = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F70ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Branded mailer profile not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F70PayloadState>;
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

  const listMailerProfiles = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F70ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateMailerProfile = async (
    principal: ProdPrincipal,
    id: string,
    input: F70UpdateInput,
  ): Promise<
    F70ServiceResult<{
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
        message: 'Branded mailer profile not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F70PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F70_EVENT_TYPE,
      source: '/api/v2/documenso/branded-mailer-reminders',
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

    const nextPayload: F70PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the mailer profile and retry'
            : 'Branded mailer profile not found',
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

  const deleteMailerProfile = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F70ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Branded mailer profile not found or already deleted',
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

  const formatSseForMailerProfile = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F70ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getMailerProfile(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F70PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F70_EVENT_TYPE,
        source: '/api/v2/documenso/branded-mailer-reminders',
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
    createMailerProfile,
    getMailerProfile,
    listMailerProfiles,
    updateMailerProfile,
    deleteMailerProfile,
    formatSseForMailerProfile,
  };
};
