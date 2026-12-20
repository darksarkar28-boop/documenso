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

export const F65_FEATURE_CODE = 'R33-F65';
export const F65_EVENT_TYPE = 'com.signet.r33.signer_proof_attachment_collector.v1';

export const F65_ALLOWED_MIME_TYPES = ['application/pdf', 'image/png', 'image/jpeg'] as const;
export const F65_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export const f65CreateSchema = z.object({
  envelopeId: z.string().min(2).max(128),
  signerEmail: z.string().email(),
  attachmentType: z.enum(['GOV_ID_COPY', 'INSURANCE_COI', 'W9_TAX_FORM', 'BANK_VOID_CHECK', 'CORPORATE_RESOLUTION']),
  mimeType: z.string().min(3).max(128),
  sizeBytes: z.number().int().positive(),
  contentSha256Hex: z.string().regex(/^[a-f0-9]{64}$/),
  malwareScanStatus: z.enum(['CLEAN', 'INFECTED', 'PENDING']),
});

export const f65UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['VERIFIED_ATTACHED', 'UNDER_REVIEW', 'REJECTED', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F65CreateInput = z.infer<typeof f65CreateSchema>;
export type F65UpdateInput = z.infer<typeof f65UpdateSchema>;

export type F65PayloadState = {
  envelopeId: string;
  signerEmail: string;
  attachmentType: F65CreateInput['attachmentType'];
  mimeType: string;
  sizeBytes: number;
  contentSha256Hex: string;
  malwareScanStatus: 'CLEAN';
  custodyDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F65ServiceResult<TData> =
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

export const validateProofAttachmentSecurity = (input: {
  mimeType: string;
  sizeBytes: number;
  malwareScanStatus: F65CreateInput['malwareScanStatus'];
}): { ok: true } | { ok: false; status: 400 | 403; code: string; message: string } => {
  if (!(F65_ALLOWED_MIME_TYPES as readonly string[]).includes(input.mimeType)) {
    return {
      ok: false,
      status: 400,
      code: 'UNSUPPORTED_ATTACHMENT_MIME',
      message: `MIME type ${input.mimeType} is not allowed; permitted types: ${F65_ALLOWED_MIME_TYPES.join(', ')}`,
    };
  }

  if (input.sizeBytes > F65_MAX_ATTACHMENT_BYTES) {
    return {
      ok: false,
      status: 400,
      code: 'ATTACHMENT_TOO_LARGE',
      message: `Attachment size exceeds maximum ${F65_MAX_ATTACHMENT_BYTES} bytes`,
    };
  }

  if (input.malwareScanStatus !== 'CLEAN') {
    return {
      ok: false,
      status: 403,
      code: 'MALWARE_SCAN_NOT_CLEAN',
      message: `Attachment cannot be accepted while malware scan status is ${input.malwareScanStatus}`,
    };
  }

  return { ok: true };
};

export const createF65ProofAttachmentService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createAttachment = async (
    principal: ProdPrincipal,
    rawInput: F65CreateInput,
    idempotencyKey: string,
  ): Promise<
    F65ServiceResult<{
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
        message: 'Signer proof-attachment collector is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for signer proof-attachment collector',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const secCheck = validateProofAttachmentSecurity({
      mimeType: rawInput.mimeType,
      sizeBytes: rawInput.sizeBytes,
      malwareScanStatus: rawInput.malwareScanStatus,
    });
    if (!secCheck.ok) {
      return {
        ok: false,
        status: secCheck.status,
        code: secCheck.code,
        message: secCheck.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const requestHash = computePayloadHash(rawInput);
    const custodyDigestHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.envelopeId}:${rawInput.signerEmail}:${rawInput.contentSha256Hex}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'VERIFIED_ATTACHED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F65_EVENT_TYPE,
      source: '/api/v2/documenso/signer-proof-attachments',
      subject: rawInput.envelopeId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        envelopeId: rawInput.envelopeId,
        attachmentType: rawInput.attachmentType,
        contentSha256Hex: rawInput.contentSha256Hex,
        custodyDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F65PayloadState = {
      envelopeId: rawInput.envelopeId,
      signerEmail: rawInput.signerEmail,
      attachmentType: rawInput.attachmentType,
      mimeType: rawInput.mimeType,
      sizeBytes: rawInput.sizeBytes,
      contentSha256Hex: rawInput.contentSha256Hex,
      malwareScanStatus: 'CLEAN',
      custodyDigestHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'VERIFIED_ATTACHED',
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
          message: 'Idempotency-Key was already used with a different proof attachment payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F65PayloadState>;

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

  const getAttachment = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F65ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Signer proof attachment not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F65PayloadState>;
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

  const listAttachments = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F65ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateAttachment = async (
    principal: ProdPrincipal,
    id: string,
    input: F65UpdateInput,
  ): Promise<
    F65ServiceResult<{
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
        message: 'Signer proof attachment not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F65PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F65_EVENT_TYPE,
      source: '/api/v2/documenso/signer-proof-attachments',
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

    const nextPayload: F65PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the proof attachment and retry'
            : 'Signer proof attachment not found',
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

  const deleteAttachment = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F65ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Signer proof attachment not found or already deleted',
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

  const formatSseForAttachment = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F65ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getAttachment(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F65PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F65_EVENT_TYPE,
        source: '/api/v2/documenso/signer-proof-attachments',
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
    createAttachment,
    getAttachment,
    listAttachments,
    updateAttachment,
    deleteAttachment,
    formatSseForAttachment,
  };
};
