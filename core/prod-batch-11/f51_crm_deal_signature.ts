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

export const F51_FEATURE_CODE = 'R33-F51';
export const F51_EVENT_TYPE = 'com.signet.r33.r26_crm_deal_to_signature_automation.v1';

export const f51CreateSchema = z.object({
  dealId: z.string().min(2).max(128),
  envelopeId: z.string().min(2).max(128),
  targetStage: z.enum(['PROPOSAL_SENT', 'SIGNED_PENDING_CLOSE', 'CLOSED_WON']),
  requiredFieldKeys: z.array(z.string().min(1).max(128)).min(1).max(30),
  fieldMapping: z.record(z.string(), z.string()),
  stageAdvanceLatencyMs: z.number().nonnegative().default(620),
});

export const f51UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['MERGED_SENT', 'CLOSED_WON_SYNCED', 'MAPPING_ERROR', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F51CreateInput = z.infer<typeof f51CreateSchema>;
export type F51UpdateInput = z.infer<typeof f51UpdateSchema>;

export type F51PayloadState = {
  dealId: string;
  envelopeId: string;
  targetStage: F51CreateInput['targetStage'];
  requiredFieldKeys: string[];
  fieldMapping: Record<string, string>;
  mappedCount: number;
  stageAdvanceLatencyMs: number;
  withinStageAdvanceSla: boolean;
  dealEnvelopeDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F51ServiceResult<TData> =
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

export const validateCrmDealFieldMapping = (
  requiredFieldKeys: readonly string[],
  fieldMapping: Readonly<Record<string, string>>,
): { ok: true; mappedCount: number } | { ok: false; code: 'UNMAPPED_CRM_FIELDS'; missingKeys: string[] } => {
  const missingKeys: string[] = [];

  for (const key of requiredFieldKeys) {
    const mappedValue = fieldMapping[key];
    if (mappedValue === undefined || mappedValue.trim().length === 0) {
      missingKeys.push(key);
    }
  }

  if (missingKeys.length > 0) {
    return {
      ok: false,
      code: 'UNMAPPED_CRM_FIELDS',
      missingKeys,
    };
  }

  return {
    ok: true,
    mappedCount: requiredFieldKeys.length,
  };
};

export const createF51CrmDealSignatureService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createDealSync = async (
    principal: ProdPrincipal,
    rawInput: F51CreateInput,
    idempotencyKey: string,
  ): Promise<
    F51ServiceResult<{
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
        message: 'CRM Deal-to-Signature Automation is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for CRM deal-to-signature syncs',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const mappingCheck = validateCrmDealFieldMapping(rawInput.requiredFieldKeys, rawInput.fieldMapping);
    if (!mappingCheck.ok) {
      return {
        ok: false,
        status: 400,
        code: mappingCheck.code,
        message: `Required CRM fields missing non-empty mappings: ${mappingCheck.missingKeys.join(', ')}`,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const initialStatus = rawInput.targetStage === 'CLOSED_WON' ? 'CLOSED_WON_SYNCED' : 'MERGED_SENT';
    const withinStageAdvanceSla = rawInput.stageAdvanceLatencyMs < 2000;

    const requestHash = computePayloadHash({
      dealId: rawInput.dealId,
      envelopeId: rawInput.envelopeId,
      targetStage: rawInput.targetStage,
      requiredFieldKeys: rawInput.requiredFieldKeys,
      fieldMapping: rawInput.fieldMapping,
    });

    const dealEnvelopeDigestHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.dealId}:${rawInput.envelopeId}:${requestHash}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: initialStatus,
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F51_EVENT_TYPE,
      source: '/api/v2/documenso/crm-deal-signature',
      subject: `${rawInput.dealId}:${rawInput.envelopeId}`,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        dealId: rawInput.dealId,
        envelopeId: rawInput.envelopeId,
        targetStage: rawInput.targetStage,
        mappedCount: mappingCheck.mappedCount,
        withinStageAdvanceSla,
        dealEnvelopeDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F51PayloadState = {
      dealId: rawInput.dealId,
      envelopeId: rawInput.envelopeId,
      targetStage: rawInput.targetStage,
      requiredFieldKeys: rawInput.requiredFieldKeys,
      fieldMapping: rawInput.fieldMapping,
      mappedCount: mappingCheck.mappedCount,
      stageAdvanceLatencyMs: rawInput.stageAdvanceLatencyMs,
      withinStageAdvanceSla,
      dealEnvelopeDigestHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: initialStatus,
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
          message: 'Idempotency-Key was already used with a different CRM deal sync payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F51PayloadState>;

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

  const getDealSync = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F51ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'CRM deal sync not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F51PayloadState>;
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

  const listDealSyncs = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F51ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateDealSync = async (
    principal: ProdPrincipal,
    id: string,
    input: F51UpdateInput,
  ): Promise<
    F51ServiceResult<{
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
        message: 'CRM deal sync not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F51PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F51_EVENT_TYPE,
      source: '/api/v2/documenso/crm-deal-signature',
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

    const nextPayload: F51PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the CRM deal sync and retry'
            : 'CRM deal sync not found',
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

  const deleteDealSync = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F51ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'CRM deal sync not found or already deleted',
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

  const formatSseForDealSync = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F51ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getDealSync(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F51PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F51_EVENT_TYPE,
        source: '/api/v2/documenso/crm-deal-signature',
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
    createDealSync,
    getDealSync,
    listDealSyncs,
    updateDealSync,
    deleteDealSync,
    formatSseForDealSync,
  };
};
