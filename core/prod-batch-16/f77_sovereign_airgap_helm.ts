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

export const F77_FEATURE_CODE = 'R33-F77';
export const F77_EVENT_TYPE = 'com.signet.r33.sovereign_air_gapped_enterprise_helm.v1';

export const f77CreateSchema = z.object({
  releaseName: z.string().min(2).max(64),
  chartVersion: z.string().min(3).max(32),
  privateRegistryHost: z.string().min(4).max(128),
  egressBlocked: z.boolean(),
  imagesPinnedByDigest: z.boolean(),
  sbomSha256Hex: z.string().regex(/^[a-f0-9]{64}$/),
  fipsModeEnabled: z.boolean().default(true),
});

export const f77UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['AIRGAP_VALIDATED', 'DEPLOYING', 'ACTIVE_SOVEREIGN', 'DRAINING', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F77CreateInput = z.infer<typeof f77CreateSchema>;
export type F77UpdateInput = z.infer<typeof f77UpdateSchema>;

export type F77PayloadState = {
  releaseName: string;
  chartVersion: string;
  privateRegistryHost: string;
  egressBlocked: boolean;
  imagesPinnedByDigest: boolean;
  sbomSha256Hex: string;
  fipsModeEnabled: boolean;
  airgapManifestDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F77ServiceResult<TData> =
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

export const validateAirgapHelmRelease = (input: {
  egressBlocked: boolean;
  imagesPinnedByDigest: boolean;
}):
  | { ok: true }
  | { ok: false; status: 403; code: 'EXTERNAL_EGRESS_FORBIDDEN'; message: string }
  | { ok: false; status: 400; code: 'IMAGE_DIGEST_PIN_REQUIRED'; message: string } => {
  if (!input.egressBlocked) {
    return {
      ok: false,
      status: 403,
      code: 'EXTERNAL_EGRESS_FORBIDDEN',
      message: 'Sovereign air-gapped Helm releases must enforce egressBlocked=true',
    };
  }

  if (!input.imagesPinnedByDigest) {
    return {
      ok: false,
      status: 400,
      code: 'IMAGE_DIGEST_PIN_REQUIRED',
      message: 'All container images must be pinned by immutable digest for air-gapped releases',
    };
  }

  return { ok: true };
};

export const createF77AirgapHelmService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createAirgapRelease = async (
    principal: ProdPrincipal,
    rawInput: F77CreateInput,
    idempotencyKey: string,
  ): Promise<
    F77ServiceResult<{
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
        message: 'Sovereign air-gap Helm service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for sovereign air-gap Helm releases',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const validation = validateAirgapHelmRelease({
      egressBlocked: rawInput.egressBlocked,
      imagesPinnedByDigest: rawInput.imagesPinnedByDigest,
    });
    if (!validation.ok) {
      return {
        ok: false,
        status: validation.status,
        code: validation.code,
        message: validation.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const requestHash = computePayloadHash(rawInput);
    const airgapManifestDigestHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.releaseName}:${rawInput.chartVersion}:${rawInput.privateRegistryHost}:${rawInput.sbomSha256Hex}:${rawInput.fipsModeEnabled}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'AIRGAP_VALIDATED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F77_EVENT_TYPE,
      source: '/api/v2/documenso/sovereign-airgap-helm',
      subject: rawInput.releaseName,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        releaseName: rawInput.releaseName,
        chartVersion: rawInput.chartVersion,
        privateRegistryHost: rawInput.privateRegistryHost,
        egressBlocked: rawInput.egressBlocked,
        imagesPinnedByDigest: rawInput.imagesPinnedByDigest,
        sbomSha256Hex: rawInput.sbomSha256Hex,
        fipsModeEnabled: rawInput.fipsModeEnabled,
        airgapManifestDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F77PayloadState = {
      releaseName: rawInput.releaseName,
      chartVersion: rawInput.chartVersion,
      privateRegistryHost: rawInput.privateRegistryHost,
      egressBlocked: rawInput.egressBlocked,
      imagesPinnedByDigest: rawInput.imagesPinnedByDigest,
      sbomSha256Hex: rawInput.sbomSha256Hex,
      fipsModeEnabled: rawInput.fipsModeEnabled,
      airgapManifestDigestHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'AIRGAP_VALIDATED',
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
          message: 'Idempotency-Key was already used with a different sovereign air-gap Helm payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F77PayloadState>;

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

  const getAirgapRelease = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F77ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Sovereign air-gap Helm release not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F77PayloadState>;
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

  const listAirgapReleases = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F77ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateAirgapRelease = async (
    principal: ProdPrincipal,
    id: string,
    input: F77UpdateInput,
  ): Promise<
    F77ServiceResult<{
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
        message: 'Sovereign air-gap Helm release not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F77PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F77_EVENT_TYPE,
      source: '/api/v2/documenso/sovereign-airgap-helm',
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

    const nextPayload: F77PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the air-gap Helm release and retry'
            : 'Sovereign air-gap Helm release not found',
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

  const deleteAirgapRelease = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F77ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Sovereign air-gap Helm release not found or already deleted',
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

  const formatSseForAirgapRelease = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F77ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getAirgapRelease(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F77PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F77_EVENT_TYPE,
        source: '/api/v2/documenso/sovereign-airgap-helm',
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
    createAirgapRelease,
    getAirgapRelease,
    listAirgapReleases,
    updateAirgapRelease,
    deleteAirgapRelease,
    formatSseForAirgapRelease,
  };
};
