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

export const F30_FEATURE_CODE = 'R33-F30';
export const F30_EVENT_TYPE = 'com.signet.r33.r34_neural_ocr_r43_attachment_ingestion.v1';

export const f30ExtractedWordSchema = z.object({
  text: z.string().min(1).max(256),
  page: z.number().int().min(1),
  bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]),
  confidence: z.number().min(0).max(1),
});

export const f30CreateSchema = z.object({
  attachmentId: z.string().min(1).max(128),
  pageCount: z.number().int().min(1).max(500),
  meanConfidence: z.number().min(0).max(1),
  hasComplexTables: z.boolean().default(false),
  cpuMsPerPage: z.number().nonnegative().default(120),
  extractedWords: z.array(f30ExtractedWordSchema).min(1).max(200),
});

export const f30UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['EXTRACTED', 'ESCALATED_VLM', 'VERIFIED', 'FAILED']),
  note: z.string().max(512).optional(),
});

export type F30CreateInput = z.infer<typeof f30CreateSchema>;
export type F30UpdateInput = z.infer<typeof f30UpdateSchema>;
export type F30ExtractedWord = z.infer<typeof f30ExtractedWordSchema>;

export type OcrPipelineEngine = 'tesseract_fast' | 'paddle_table' | 'surya_layout' | 'minicpm_v_vision';

export type F30PayloadState = {
  attachmentId: string;
  pageCount: number;
  meanConfidence: number;
  hasComplexTables: boolean;
  cpuMsPerPage: number;
  withinCpuSla: boolean;
  selectedEngine: OcrPipelineEngine;
  extractedWords: F30ExtractedWord[];
  extractionAttestationHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F30ServiceResult<TData> =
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

export const selectOcrPipelineEngine = (meanConfidence: number, hasComplexTables: boolean): OcrPipelineEngine => {
  if (meanConfidence >= 0.9 && !hasComplexTables) {
    return 'tesseract_fast';
  }

  if (hasComplexTables && meanConfidence >= 0.75) {
    return 'paddle_table';
  }

  if (meanConfidence >= 0.65) {
    return 'surya_layout';
  }

  return 'minicpm_v_vision';
};

export const createF30NeuralOcrService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createExtractionJob = async (
    principal: ProdPrincipal,
    rawInput: F30CreateInput,
    idempotencyKey: string,
  ): Promise<
    F30ServiceResult<{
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
        message: 'Neural OCR service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for neural OCR extraction',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const selectedEngine = selectOcrPipelineEngine(rawInput.meanConfidence, rawInput.hasComplexTables);
    const withinCpuSla = rawInput.cpuMsPerPage < 180;
    const requestHash = computePayloadHash({
      attachmentId: rawInput.attachmentId,
      pageCount: rawInput.pageCount,
      meanConfidence: rawInput.meanConfidence,
      hasComplexTables: rawInput.hasComplexTables,
      cpuMsPerPage: rawInput.cpuMsPerPage,
      selectedEngine,
      extractedWords: rawInput.extractedWords,
    });

    const extractionAttestationHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.attachmentId}:${selectedEngine}:${requestHash}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'EXTRACTED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F30_EVENT_TYPE,
      source: '/api/v2/documenso/neural-ocr',
      subject: rawInput.attachmentId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        attachmentId: rawInput.attachmentId,
        pageCount: rawInput.pageCount,
        meanConfidence: rawInput.meanConfidence,
        hasComplexTables: rawInput.hasComplexTables,
        selectedEngine,
        wordCount: rawInput.extractedWords.length,
        withinCpuSla,
        extractionAttestationHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F30PayloadState = {
      attachmentId: rawInput.attachmentId,
      pageCount: rawInput.pageCount,
      meanConfidence: rawInput.meanConfidence,
      hasComplexTables: rawInput.hasComplexTables,
      cpuMsPerPage: rawInput.cpuMsPerPage,
      withinCpuSla,
      selectedEngine,
      extractedWords: rawInput.extractedWords,
      extractionAttestationHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'EXTRACTED',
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
          message: 'Idempotency-Key was already used with a different OCR extraction payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F30PayloadState>;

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

  const getExtractionJob = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F30ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'OCR extraction job not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F30PayloadState>;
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

  const listExtractionJobs = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F30ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateExtractionJob = async (
    principal: ProdPrincipal,
    id: string,
    input: F30UpdateInput,
  ): Promise<
    F30ServiceResult<{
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
        message: 'OCR extraction job not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F30PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash({ status: input.status, note: input.note }),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F30_EVENT_TYPE,
      source: '/api/v2/documenso/neural-ocr',
      subject: existing.id,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        fromStatus: existing.status,
        toStatus: input.status,
        version: input.expectedVersion + 1,
        selectedEngine: prevPayload.selectedEngine,
        auditChecksum: nextAuditChecksum,
      },
    });

    const nextPayload: F30PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the OCR extraction job and retry'
            : 'OCR extraction job not found',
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

  const deleteExtractionJob = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F30ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'OCR extraction job not found or already deleted',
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

  const formatSseForExtractionJob = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F30ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getExtractionJob(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F30PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F30_EVENT_TYPE,
        source: '/api/v2/documenso/neural-ocr',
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
    createExtractionJob,
    getExtractionJob,
    listExtractionJobs,
    updateExtractionJob,
    deleteExtractionJob,
    formatSseForExtractionJob,
  };
};
