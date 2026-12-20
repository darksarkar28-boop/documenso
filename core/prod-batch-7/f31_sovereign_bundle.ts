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

export const F31_FEATURE_CODE = 'R33-F31';
export const F31_EVENT_TYPE = 'com.signet.r33.air_gapped_sovereign_docker_helm_bundle.v1';

const SHA256_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

export const f31ContainerImageSchema = z.object({
  name: z.string().min(1).max(256),
  digest: z.string().min(1).max(128),
});

export const f31CreateSchema = z.object({
  releaseVersion: z.string().min(1).max(64),
  helmChartVersion: z.string().min(1).max(64),
  airGappedMode: z.boolean().default(true),
  containerImages: z.array(f31ContainerImageSchema).min(1).max(30),
  coldBootSeconds: z.number().nonnegative().default(48),
});

export const f31UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['VERIFIED', 'RECONCILING', 'DEPLOYED', 'ROLLED_BACK']),
  note: z.string().max(512).optional(),
});

export type F31ContainerImage = z.infer<typeof f31ContainerImageSchema>;
export type F31CreateInput = z.infer<typeof f31CreateSchema>;
export type F31UpdateInput = z.infer<typeof f31UpdateSchema>;

export type F31ImageValidationResult =
  | {
      ok: true;
    }
  | {
      ok: false;
      offendingImage: string;
    };

export type F31PayloadState = {
  releaseVersion: string;
  helmChartVersion: string;
  airGappedMode: boolean;
  containerImages: F31ContainerImage[];
  coldBootSeconds: number;
  withinBootSla: boolean;
  manifestSignatureHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F31ServiceResult<TData> =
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

export const validateAirGappedImages = (
  images: readonly F31ContainerImage[],
  airGappedMode: boolean,
): F31ImageValidationResult => {
  if (!airGappedMode) {
    return { ok: true };
  }

  for (const image of images) {
    const endsWithLatest = image.name.endsWith(':latest');
    const validDigest = SHA256_DIGEST_PATTERN.test(image.digest);
    if (endsWithLatest || !validDigest) {
      return {
        ok: false,
        offendingImage: image.name,
      };
    }
  }

  return { ok: true };
};

export const createF31SovereignBundleService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createReleaseMeta = async (
    principal: ProdPrincipal,
    rawInput: F31CreateInput,
    idempotencyKey: string,
  ): Promise<
    F31ServiceResult<{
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
        message: 'Sovereign bundle service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for sovereign bundle releases',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const imageValidation = validateAirGappedImages(rawInput.containerImages, rawInput.airGappedMode);
    if (!imageValidation.ok) {
      return {
        ok: false,
        status: 400,
        code: 'UNPINNED_AIRGAPPED_IMAGE',
        message: `Air-gapped mode requires pinned sha256 digests and forbids :latest tags (offending image: ${imageValidation.offendingImage})`,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const withinBootSla = rawInput.coldBootSeconds < 90;
    const requestHash = computePayloadHash({
      releaseVersion: rawInput.releaseVersion,
      helmChartVersion: rawInput.helmChartVersion,
      airGappedMode: rawInput.airGappedMode,
      containerImages: rawInput.containerImages,
      coldBootSeconds: rawInput.coldBootSeconds,
    });

    const manifestSignatureHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.releaseVersion}:${rawInput.helmChartVersion}:${requestHash}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'VERIFIED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F31_EVENT_TYPE,
      source: '/api/v2/documenso/sovereign-bundle',
      subject: rawInput.releaseVersion,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        releaseVersion: rawInput.releaseVersion,
        helmChartVersion: rawInput.helmChartVersion,
        airGappedMode: rawInput.airGappedMode,
        imageCount: rawInput.containerImages.length,
        coldBootSeconds: rawInput.coldBootSeconds,
        withinBootSla,
        manifestSignatureHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F31PayloadState = {
      releaseVersion: rawInput.releaseVersion,
      helmChartVersion: rawInput.helmChartVersion,
      airGappedMode: rawInput.airGappedMode,
      containerImages: rawInput.containerImages,
      coldBootSeconds: rawInput.coldBootSeconds,
      withinBootSla,
      manifestSignatureHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'VERIFIED',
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
          message: 'Idempotency-Key was already used with a different sovereign bundle payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F31PayloadState>;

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

  const getReleaseMeta = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F31ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Sovereign bundle release record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F31PayloadState>;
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

  const listReleaseMetas = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F31ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateReleaseMeta = async (
    principal: ProdPrincipal,
    id: string,
    input: F31UpdateInput,
  ): Promise<
    F31ServiceResult<{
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
        message: 'Sovereign bundle release record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F31PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F31_EVENT_TYPE,
      source: '/api/v2/documenso/sovereign-bundle',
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

    const nextPayload: F31PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the sovereign bundle record and retry'
            : 'Sovereign bundle release record not found',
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

  const deleteReleaseMeta = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F31ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Sovereign bundle release record not found or already deleted',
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

  const formatSseForReleaseMeta = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F31ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getReleaseMeta(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F31PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F31_EVENT_TYPE,
        source: '/api/v2/documenso/sovereign-bundle',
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
    createReleaseMeta,
    getReleaseMeta,
    listReleaseMetas,
    updateReleaseMeta,
    deleteReleaseMeta,
    formatSseForReleaseMeta,
  };
};
