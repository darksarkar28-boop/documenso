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

export const F48_FEATURE_CODE = 'R33-F48';
export const F48_EVENT_TYPE = 'com.signet.r33.r34_ocr_scanned_field_auto_placement.v1';

export const f48DetectedFieldSchema = z.object({
  fieldType: z.enum(['SIGNATURE', 'DATE', 'INITIALS', 'NAME']),
  page: z.number().int().min(1),
  iouScore: z.number().min(0).max(1),
  confidence: z.number().min(0).max(1),
});

export const f48CreateSchema = z.object({
  envelopeId: z.string().min(2).max(128),
  sourceDpi: z.number().int().min(72).max(1200).default(300),
  pageCount: z.number().int().min(1).max(500).default(10),
  scanLatencyMs: z.number().min(0).default(1450),
  detectedFields: z.array(f48DetectedFieldSchema).min(1).max(200),
});

export const f48UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['AUTO_PLACED', 'CONFIDENCE_REVIEW_REQUIRED', 'CONFIRMED', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F48DetectedField = z.infer<typeof f48DetectedFieldSchema>;
export type F48CreateInput = z.infer<typeof f48CreateSchema>;
export type F48UpdateInput = z.infer<typeof f48UpdateSchema>;

export type F48PlacementEvaluation = {
  initialStatus: 'AUTO_PLACED' | 'CONFIDENCE_REVIEW_REQUIRED';
  avgIou: number;
  minConfidence: number;
  meetsIouTarget: boolean;
};

export type F48PayloadState = {
  envelopeId: string;
  sourceDpi: number;
  pageCount: number;
  scanLatencyMs: number;
  withinScanSla: boolean;
  detectedFields: F48DetectedField[];
  avgIou: number;
  minConfidence: number;
  meetsIouTarget: boolean;
  placementManifestSignatureHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F48ServiceResult<TData> =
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

export const evaluateOcrFieldPlacements = (
  sourceDpi: number,
  detectedFields: readonly F48DetectedField[],
): F48PlacementEvaluation => {
  const avgIou =
    detectedFields.length > 0
      ? detectedFields.reduce((sum, field) => sum + field.iouScore, 0) / detectedFields.length
      : 0;
  const minConfidence = detectedFields.length > 0 ? Math.min(...detectedFields.map((field) => field.confidence)) : 0;
  const meetsIouTarget = avgIou >= 0.94;

  if (sourceDpi < 150 || minConfidence < 0.85) {
    return {
      initialStatus: 'CONFIDENCE_REVIEW_REQUIRED',
      avgIou,
      minConfidence,
      meetsIouTarget,
    };
  }

  return {
    initialStatus: 'AUTO_PLACED',
    avgIou,
    minConfidence,
    meetsIouTarget,
  };
};

export const createF48OcrFieldAutoPlacementService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createPlacementRun = async (
    principal: ProdPrincipal,
    rawInput: F48CreateInput,
    idempotencyKey: string,
  ): Promise<
    F48ServiceResult<{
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
        message: 'OCR field auto-placement is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for OCR field auto-placement runs',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const evaluation = evaluateOcrFieldPlacements(rawInput.sourceDpi, rawInput.detectedFields);
    const withinScanSla = rawInput.scanLatencyMs < 3000;

    const requestHash = computePayloadHash({
      envelopeId: rawInput.envelopeId,
      sourceDpi: rawInput.sourceDpi,
      pageCount: rawInput.pageCount,
      detectedFields: rawInput.detectedFields,
    });

    const placementManifestSignatureHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.envelopeId}:${rawInput.sourceDpi}:${rawInput.pageCount}:${requestHash}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: evaluation.initialStatus,
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F48_EVENT_TYPE,
      source: '/api/v2/documenso/ocr-field-auto-placement',
      subject: `${rawInput.envelopeId}:${evaluation.initialStatus}`,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        envelopeId: rawInput.envelopeId,
        sourceDpi: rawInput.sourceDpi,
        pageCount: rawInput.pageCount,
        avgIou: evaluation.avgIou,
        minConfidence: evaluation.minConfidence,
        meetsIouTarget: evaluation.meetsIouTarget,
        withinScanSla,
        placementManifestSignatureHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F48PayloadState = {
      envelopeId: rawInput.envelopeId,
      sourceDpi: rawInput.sourceDpi,
      pageCount: rawInput.pageCount,
      scanLatencyMs: rawInput.scanLatencyMs,
      withinScanSla,
      detectedFields: rawInput.detectedFields,
      avgIou: evaluation.avgIou,
      minConfidence: evaluation.minConfidence,
      meetsIouTarget: evaluation.meetsIouTarget,
      placementManifestSignatureHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: evaluation.initialStatus,
        payloadJson: payloadState as unknown as Record<string, unknown>,
        auditChecksum: latestAuditChecksum,
        unitsConsumed: rawInput.pageCount,
      });

      resilience.recordTenantSuccess(principal.tenantId);

      if (persisted.outcome === 'CONFLICT') {
        return {
          ok: false,
          status: 409,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'Idempotency-Key was already used with a different OCR field auto-placement payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F48PayloadState>;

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

  const getPlacementRun = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F48ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'OCR field auto-placement run not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F48PayloadState>;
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

  const listPlacementRuns = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F48ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updatePlacementRun = async (
    principal: ProdPrincipal,
    id: string,
    input: F48UpdateInput,
  ): Promise<
    F48ServiceResult<{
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
        message: 'OCR field auto-placement run not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F48PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F48_EVENT_TYPE,
      source: '/api/v2/documenso/ocr-field-auto-placement',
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

    const nextPayload: F48PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the placement run and retry'
            : 'OCR field auto-placement run not found',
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

  const deletePlacementRun = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F48ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'OCR field auto-placement run not found or already deleted',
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

  const formatSseForPlacementRun = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F48ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getPlacementRun(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F48PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F48_EVENT_TYPE,
        source: '/api/v2/documenso/ocr-field-auto-placement',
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
    createPlacementRun,
    getPlacementRun,
    listPlacementRuns,
    updatePlacementRun,
    deletePlacementRun,
    formatSseForPlacementRun,
  };
};
