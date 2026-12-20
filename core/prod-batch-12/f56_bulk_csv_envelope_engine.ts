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

export const F56_FEATURE_CODE = 'R33-F56';
export const F56_EVENT_TYPE = 'com.signet.r33.bulk_csv_api_mass_envelope_engine.v1';

export const f56RecipientRowSchema = z.object({
  rowIndex: z.number().int().positive(),
  recipientEmail: z.string().email(),
  recipientName: z.string().min(1).max(128),
  locale: z.string().min(2).max(16).default('en'),
});

export const f56CreateSchema = z.object({
  templateId: z.string().min(2).max(128),
  batchLabel: z.string().min(2).max(128),
  rows: z.array(f56RecipientRowSchema).min(1).max(500),
  maxInvalidRowRatio: z.number().min(0).max(1).default(0.5),
});

export const f56UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['QUEUED', 'DISPATCHING', 'COMPLETED_WITH_ERRORS', 'COMPLETED', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F56RecipientRow = z.infer<typeof f56RecipientRowSchema>;
export type F56CreateInput = z.infer<typeof f56CreateSchema>;
export type F56UpdateInput = z.infer<typeof f56UpdateSchema>;

export type F56BatchValidationResult = {
  validRows: F56RecipientRow[];
  duplicateEmails: string[];
  acceptedCount: number;
  duplicateCount: number;
};

export type F56PayloadState = {
  templateId: string;
  batchLabel: string;
  maxInvalidRowRatio: number;
  acceptedCount: number;
  duplicateCount: number;
  duplicateEmails: string[];
  validRows: F56RecipientRow[];
  batchManifestChecksumHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F56ServiceResult<TData> =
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

export const validateBulkCsvBatchRows = (rows: F56RecipientRow[]): F56BatchValidationResult => {
  const seenEmails = new Set<string>();
  const validRows: F56RecipientRow[] = [];
  const duplicateEmails: string[] = [];

  for (const row of rows) {
    const normalizedEmail = row.recipientEmail.trim().toLowerCase();
    if (!normalizedEmail) {
      continue;
    }

    if (seenEmails.has(normalizedEmail)) {
      duplicateEmails.push(normalizedEmail);
      continue;
    }

    seenEmails.add(normalizedEmail);
    validRows.push({
      rowIndex: row.rowIndex,
      recipientEmail: normalizedEmail,
      recipientName: row.recipientName.trim(),
      locale: row.locale,
    });
  }

  return {
    validRows,
    duplicateEmails,
    acceptedCount: validRows.length,
    duplicateCount: duplicateEmails.length,
  };
};

export const createF56BulkCsvEnvelopeService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createBulkBatch = async (
    principal: ProdPrincipal,
    rawInput: F56CreateInput,
    idempotencyKey: string,
  ): Promise<
    F56ServiceResult<{
      record: FeatureStateRow;
      replayed: boolean;
      event: CloudEventEnvelope<Record<string, unknown>>;
      validation: F56BatchValidationResult;
    }>
  > => {
    const startMark = performance.now();

    if (resilience.isTenantDegraded(principal.tenantId)) {
      return {
        ok: false,
        status: 503,
        code: 'TENANT_CIRCUIT_OPEN',
        message: 'Bulk CSV/API mass-envelope engine is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for bulk CSV/API mass-envelope engine',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const validation = validateBulkCsvBatchRows(rawInput.rows);
    if (validation.acceptedCount === 0) {
      return {
        ok: false,
        status: 400,
        code: 'NO_VALID_ROWS',
        message: 'Bulk CSV batch must contain at least one unique valid recipient row',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const requestHash = computePayloadHash({
      templateId: rawInput.templateId,
      batchLabel: rawInput.batchLabel,
      validRows: validation.validRows,
      maxInvalidRowRatio: rawInput.maxInvalidRowRatio,
    });

    const batchManifestChecksumHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.templateId}:${rawInput.batchLabel}:${validation.acceptedCount}:${requestHash}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'QUEUED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F56_EVENT_TYPE,
      source: '/api/v2/documenso/bulk-csv-envelope-engine',
      subject: rawInput.templateId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        templateId: rawInput.templateId,
        batchLabel: rawInput.batchLabel,
        acceptedCount: validation.acceptedCount,
        duplicateCount: validation.duplicateCount,
        batchManifestChecksumHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F56PayloadState = {
      templateId: rawInput.templateId,
      batchLabel: rawInput.batchLabel,
      maxInvalidRowRatio: rawInput.maxInvalidRowRatio,
      acceptedCount: validation.acceptedCount,
      duplicateCount: validation.duplicateCount,
      duplicateEmails: validation.duplicateEmails,
      validRows: validation.validRows,
      batchManifestChecksumHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'QUEUED',
        payloadJson: payloadState as unknown as Record<string, unknown>,
        auditChecksum: latestAuditChecksum,
        unitsConsumed: validation.acceptedCount,
      });

      resilience.recordTenantSuccess(principal.tenantId);

      if (persisted.outcome === 'CONFLICT') {
        return {
          ok: false,
          status: 409,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'Idempotency-Key was already used with a different bulk CSV batch payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F56PayloadState>;

      return {
        ok: true,
        status: persisted.outcome === 'CREATED' ? 201 : 200,
        data: {
          record: persisted.record,
          replayed: persisted.outcome === 'REPLAYED',
          event: persistedPayload.latestEvent ?? event,
          validation,
        },
        latencyMs: measureServerLatencyMs(startMark),
      };
    } catch (error) {
      resilience.recordTenantFailure(principal.tenantId);
      throw error;
    }
  };

  const getBulkBatch = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F56ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Bulk CSV batch not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F56PayloadState>;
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

  const listBulkBatches = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F56ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateBulkBatch = async (
    principal: ProdPrincipal,
    id: string,
    input: F56UpdateInput,
  ): Promise<
    F56ServiceResult<{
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
        message: 'Bulk CSV batch not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F56PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F56_EVENT_TYPE,
      source: '/api/v2/documenso/bulk-csv-envelope-engine',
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

    const nextPayload: F56PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the bulk CSV batch and retry'
            : 'Bulk CSV batch not found',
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

  const deleteBulkBatch = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F56ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Bulk CSV batch not found or already deleted',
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

  const formatSseForBulkBatch = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F56ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getBulkBatch(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F56PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F56_EVENT_TYPE,
        source: '/api/v2/documenso/bulk-csv-envelope-engine',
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
    createBulkBatch,
    getBulkBatch,
    listBulkBatches,
    updateBulkBatch,
    deleteBulkBatch,
    formatSseForBulkBatch,
  };
};
