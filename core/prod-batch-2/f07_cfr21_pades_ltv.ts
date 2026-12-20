import { performance } from 'node:perf_hooks';
import { z } from 'zod';

import type { FeatureStateRepository, FeatureStateRow } from '../prod-batch-1/prisma_repositories';
import {
  type AuditTransition,
  appendAuditTransition,
  type CloudEventEnvelope,
  canonicalJson,
  computePayloadHash,
  createCloudEvent,
  createTenantResilienceController,
  formatCloudEventSse,
  hmacSha256Hex,
  measureServerLatencyMs,
  sha256Hex,
  verifyAuditChain,
} from '../prod-batch-1/shared_primitives';
import type { ProdPrincipal } from '../prod-foundation/prod_auth_guard';

export const F07_FEATURE_CODE = 'R33-F07';
export const F07_EVENT_TYPE = 'com.signet.r33.21_cfr_part_11_pades_ltv_archival.v1';

export const f07DownstreamTargetSchema = z.object({
  targetId: z.string().min(1).max(64),
  endpointUrl: z.string().url(),
  maxRetries: z.number().int().min(0).max(10).default(3),
});

export const f07CreateSchema = z.object({
  documentId: z.string().min(1).max(128),
  envelopeId: z.string().min(1).max(128),
  retentionYears: z.number().int().min(1).max(30),
  documentSha256: z.string().regex(/^[a-f0-9]{64}$/i, 'documentSha256 must be a 64-char hex SHA-256 digest'),
  archivalStandard: z.enum(['PADES_B_LTV', 'PADES_B_LTA', 'CFR21_PART11_DUAL']),
  signerMeaning: z.enum(['AUTHORSHIP', 'APPROVAL', 'REVIEW', 'WITNESS']),
  dualControlApproverEmail: z.string().email().optional(),
  downstreamTargets: z.array(f07DownstreamTargetSchema).min(1).max(16),
  retryAttempt: z.number().int().min(0).max(10).default(0),
});

export const f07UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['ARCHIVED', 'LTV_VERIFIED', 'HOLD_ACTIVE', 'RETRY_SCHEDULED', 'FAILED']),
  ltvManifestHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/i, 'ltvManifestHash must be a 64-char hex SHA-256 digest')
    .optional(),
  reason: z.string().max(512).optional(),
});

export type F07DownstreamTarget = z.infer<typeof f07DownstreamTargetSchema>;
export type F07CreateInput = z.infer<typeof f07CreateSchema>;
export type F07UpdateInput = z.infer<typeof f07UpdateSchema>;

export type F07DownstreamDispatchPlan = {
  targetId: string;
  endpointUrl: string;
  maxRetries: number;
  effectiveAttempt: number;
  nextBackoffMs: number;
};

export type F07ArchivalManifest = {
  standard: F07CreateInput['archivalStandard'];
  tenantId: string;
  actorId: string;
  documentId: string;
  envelopeId: string;
  documentSha256: string;
  retentionYears: number;
  archivedAt: string;
  retainUntil: string;
  cfr21Part11: {
    signerMeaning: F07CreateInput['signerMeaning'];
    dualControlRequired: boolean;
    dualControlApproverEmail: string | null;
    electronicRecordIntegrity: 'TAMPER_EVIDENT_HMAC_SHA256';
  };
  padesLtv: {
    profile: F07CreateInput['archivalStandard'];
    dssEmbedded: true;
    revocationDataEmbedded: true;
    archiveTimestampRequired: boolean;
  };
  downstreamDispatches: F07DownstreamDispatchPlan[];
  manifestHash: string;
  hmacSeal: string;
};

export type F07PayloadState = {
  documentId: string;
  envelopeId: string;
  retentionYears: number;
  documentSha256: string;
  archivalStandard: F07CreateInput['archivalStandard'];
  signerMeaning: F07CreateInput['signerMeaning'];
  dualControlApproverEmail?: string;
  downstreamTargets: F07DownstreamTarget[];
  retryAttempt: number;
  nextRetryBackoffMs: number;
  manifest: F07ArchivalManifest;
  ltvManifestHash: string;
  reason?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F07ServiceResult<TData> =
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

export const computeExponentialJitterBackoffMs = (
  attempt: number,
  baseMs = 250,
  maxMs = 30_000,
  seedHex?: string,
): number => {
  const clampedAttempt = Math.max(0, Math.min(20, Math.floor(attempt)));
  const normalizedBase = Math.max(1, Math.floor(baseMs));
  const normalizedMax = Math.max(normalizedBase, Math.floor(maxMs));
  const exponential = Math.min(normalizedMax, normalizedBase * 2 ** clampedAttempt);
  const seedInput = seedHex ? `${seedHex}:${clampedAttempt}` : `f07-backoff:${clampedAttempt}`;
  const digest = sha256Hex(seedInput);
  const jitterInt = Number.parseInt(digest.slice(0, 8), 16);
  const jitterRatio = jitterInt / 0x1_0000_0000;
  const half = Math.floor(exponential / 2);
  const jitterSpan = Math.max(0, exponential - half);

  return Math.min(normalizedMax, Math.max(1, half + Math.floor(jitterRatio * (jitterSpan + 1))));
};

export const buildPadesLtvArchivalManifest = (params: {
  tenantId: string;
  actorId: string;
  documentId: string;
  envelopeId: string;
  documentSha256: string;
  archivalStandard: F07CreateInput['archivalStandard'];
  signerMeaning: F07CreateInput['signerMeaning'];
  retentionYears: number;
  dualControlApproverEmail?: string;
  downstreamTargets: readonly F07DownstreamTarget[];
  retryAttempt: number;
  signingSecret: string;
  archivedAt?: string;
}): F07ArchivalManifest => {
  const archivedAt = params.archivedAt ?? new Date().toISOString();
  const retainDate = new Date(archivedAt);
  retainDate.setUTCFullYear(retainDate.getUTCFullYear() + params.retentionYears);
  const retainUntil = retainDate.toISOString();
  const normalizedDocSha256 = params.documentSha256.toLowerCase();

  const downstreamDispatches: F07DownstreamDispatchPlan[] = params.downstreamTargets.map((target) => {
    const effectiveAttempt = Math.min(params.retryAttempt, target.maxRetries);
    const seed = `${params.tenantId}:${params.documentId}:${target.targetId}:${normalizedDocSha256}`;

    return {
      targetId: target.targetId,
      endpointUrl: target.endpointUrl,
      maxRetries: target.maxRetries,
      effectiveAttempt,
      nextBackoffMs: computeExponentialJitterBackoffMs(effectiveAttempt, 250, 30_000, seed),
    };
  });

  const manifestBody = {
    standard: params.archivalStandard,
    tenantId: params.tenantId,
    actorId: params.actorId,
    documentId: params.documentId,
    envelopeId: params.envelopeId,
    documentSha256: normalizedDocSha256,
    retentionYears: params.retentionYears,
    archivedAt,
    retainUntil,
    cfr21Part11: {
      signerMeaning: params.signerMeaning,
      dualControlRequired: params.archivalStandard === 'CFR21_PART11_DUAL',
      dualControlApproverEmail: params.dualControlApproverEmail ?? null,
      electronicRecordIntegrity: 'TAMPER_EVIDENT_HMAC_SHA256' as const,
    },
    padesLtv: {
      profile: params.archivalStandard,
      dssEmbedded: true as const,
      revocationDataEmbedded: true as const,
      archiveTimestampRequired: params.archivalStandard !== 'PADES_B_LTV',
    },
    downstreamDispatches,
  };

  const manifestHash = sha256Hex(canonicalJson(manifestBody));
  const sealInput = canonicalJson({
    manifestHash,
    tenantId: params.tenantId,
    documentId: params.documentId,
    envelopeId: params.envelopeId,
    documentSha256: normalizedDocSha256,
    standard: params.archivalStandard,
  });
  const hmacSeal = hmacSha256Hex(sealInput, params.signingSecret);

  return {
    ...manifestBody,
    manifestHash,
    hmacSeal,
  };
};

export const createF07Cfr21PadesLtvService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createArchive = async (
    principal: ProdPrincipal,
    rawInput: F07CreateInput,
    idempotencyKey: string,
  ): Promise<
    F07ServiceResult<{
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
        message: 'Tenant 21 CFR Part 11 / PAdES-LTV archival pipeline is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for 21 CFR Part 11 / PAdES-LTV archival creation',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const requestHash = computePayloadHash(rawInput);
    const signingSecret = deps.getSigningSecret();
    const manifest = buildPadesLtvArchivalManifest({
      tenantId: principal.tenantId,
      actorId: principal.actorId,
      documentId: rawInput.documentId,
      envelopeId: rawInput.envelopeId,
      documentSha256: rawInput.documentSha256,
      archivalStandard: rawInput.archivalStandard,
      signerMeaning: rawInput.signerMeaning,
      retentionYears: rawInput.retentionYears,
      dualControlApproverEmail: rawInput.dualControlApproverEmail,
      downstreamTargets: rawInput.downstreamTargets,
      retryAttempt: rawInput.retryAttempt,
      signingSecret,
    });
    const nextRetryBackoffMs = computeExponentialJitterBackoffMs(
      rawInput.retryAttempt,
      250,
      30_000,
      `${principal.tenantId}:${rawInput.documentId}:${requestHash}`,
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'ARCHIVED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });

    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';
    const event = createCloudEvent({
      type: F07_EVENT_TYPE,
      source: '/api/v2/documenso/cfr21-pades-ltv',
      subject: rawInput.documentId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        documentId: rawInput.documentId,
        envelopeId: rawInput.envelopeId,
        archivalStandard: rawInput.archivalStandard,
        signerMeaning: rawInput.signerMeaning,
        retentionYears: rawInput.retentionYears,
        manifestHash: manifest.manifestHash,
        hmacSeal: manifest.hmacSeal,
        nextRetryBackoffMs,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F07PayloadState = {
      documentId: rawInput.documentId,
      envelopeId: rawInput.envelopeId,
      retentionYears: rawInput.retentionYears,
      documentSha256: rawInput.documentSha256.toLowerCase(),
      archivalStandard: rawInput.archivalStandard,
      signerMeaning: rawInput.signerMeaning,
      dualControlApproverEmail: rawInput.dualControlApproverEmail,
      downstreamTargets: rawInput.downstreamTargets,
      retryAttempt: rawInput.retryAttempt,
      nextRetryBackoffMs,
      manifest,
      ltvManifestHash: manifest.manifestHash,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'ARCHIVED',
        payloadJson: payloadState as unknown as Record<string, unknown>,
        auditChecksum: latestAuditChecksum,
        unitsConsumed: rawInput.downstreamTargets.length,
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

      const persistedPayload = persisted.record.payload_json as Partial<F07PayloadState>;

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

  const getArchive = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F07ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: '21 CFR Part 11 / PAdES-LTV archive not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F07PayloadState>;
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

  const listArchives = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F07ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateArchive = async (
    principal: ProdPrincipal,
    id: string,
    input: F07UpdateInput,
  ): Promise<
    F07ServiceResult<{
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
        message: '21 CFR Part 11 / PAdES-LTV archive not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F07PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const updateHash = computePayloadHash(input);
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: updateHash,
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;
    const nextRetryAttempt =
      input.status === 'RETRY_SCHEDULED' ? Math.min(10, (prevPayload.retryAttempt ?? 0) + 1) : prevPayload.retryAttempt;
    const nextRetryBackoffMs =
      input.status === 'RETRY_SCHEDULED'
        ? computeExponentialJitterBackoffMs(
            nextRetryAttempt,
            250,
            30_000,
            `${principal.tenantId}:${existing.id}:${updateHash}`,
          )
        : prevPayload.nextRetryBackoffMs;
    const resolvedLtvManifestHash = input.ltvManifestHash?.toLowerCase() ?? prevPayload.ltvManifestHash;

    const event = createCloudEvent({
      type: F07_EVENT_TYPE,
      source: '/api/v2/documenso/cfr21-pades-ltv',
      subject: existing.id,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        fromStatus: existing.status,
        toStatus: input.status,
        version: input.expectedVersion + 1,
        ltvManifestHash: resolvedLtvManifestHash,
        nextRetryBackoffMs,
        auditChecksum: nextAuditChecksum,
      },
    });

    const nextPayload: F07PayloadState = {
      ...prevPayload,
      retryAttempt: nextRetryAttempt,
      nextRetryBackoffMs,
      ltvManifestHash: resolvedLtvManifestHash,
      reason: input.reason ?? prevPayload.reason,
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
            ? 'Optimistic lock version mismatch; refresh the archive and retry'
            : '21 CFR Part 11 / PAdES-LTV archive not found',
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

  const deleteArchive = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F07ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: '21 CFR Part 11 / PAdES-LTV archive not found or already deleted',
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

  const formatSseForArchive = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F07ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getArchive(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F07PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F07_EVENT_TYPE,
        source: '/api/v2/documenso/cfr21-pades-ltv',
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
    createArchive,
    getArchive,
    listArchives,
    updateArchive,
    deleteArchive,
    formatSseForArchive,
  };
};
