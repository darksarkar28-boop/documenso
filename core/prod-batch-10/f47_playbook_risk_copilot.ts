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

export const F47_FEATURE_CODE = 'R33-F47';
export const F47_EVENT_TYPE = 'com.signet.r33.ai_contract_playbook_risk_copilot.v1';

export const f47FindingSchema = z.object({
  clauseId: z.string().min(1).max(64),
  riskCategory: z.enum(['INDEMNITY', 'LIABILITY_CAP', 'AUTO_RENEWAL', 'IP_ASSIGNMENT', 'GOVERNING_LAW']),
  severity: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']),
  page: z.number().int().min(1).optional(),
  bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
  suggestedFallbackClauseId: z.string().min(1).max(64).optional(),
});

export const f47CreateSchema = z.object({
  envelopeId: z.string().min(2).max(128),
  playbookId: z.string().min(2).max(128),
  pageCount: z.number().int().min(1).max(500).default(20),
  auditLatencyMs: z.number().nonnegative().default(1850),
  findings: z.array(f47FindingSchema).min(1).max(200),
});

export const f47UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['RISK_AUDITED', 'LEGAL_REVIEW_REQUIRED', 'APPROVED', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F47CreateInput = z.infer<typeof f47CreateSchema>;
export type F47UpdateInput = z.infer<typeof f47UpdateSchema>;

export type F47PayloadState = {
  envelopeId: string;
  playbookId: string;
  pageCount: number;
  riskScore: number;
  highSeverityCount: number;
  allFindingsCited: true;
  withinAuditSla: boolean;
  citationDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F47ServiceResult<TData> =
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

export const verifyPlaybookFindingsCitations = (
  findings: readonly z.infer<typeof f47FindingSchema>[],
):
  | { ok: true; riskScore: number; highSeverityCount: number }
  | { ok: false; code: 'UNCITED_FINDING_REJECTED'; uncitedClauseIds: string[] } => {
  const uncitedClauseIds: string[] = [];
  let weightSum = 0;
  let highSeverityCount = 0;

  for (const finding of findings) {
    if (finding.page === undefined || finding.bbox === undefined) {
      uncitedClauseIds.push(finding.clauseId);
      continue;
    }

    if (finding.severity === 'CRITICAL') {
      weightSum += 35;
      highSeverityCount += 1;
    } else if (finding.severity === 'HIGH') {
      weightSum += 22;
      highSeverityCount += 1;
    } else if (finding.severity === 'MEDIUM') {
      weightSum += 10;
    } else {
      weightSum += 4;
    }
  }

  if (uncitedClauseIds.length > 0) {
    return {
      ok: false,
      code: 'UNCITED_FINDING_REJECTED',
      uncitedClauseIds,
    };
  }

  return {
    ok: true,
    riskScore: Math.min(100, weightSum),
    highSeverityCount,
  };
};

export const createF47PlaybookRiskCopilotService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createRiskAudit = async (
    principal: ProdPrincipal,
    rawInput: F47CreateInput,
    idempotencyKey: string,
  ): Promise<
    F47ServiceResult<{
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
        message: 'AI Contract Playbook Risk Copilot is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for playbook risk audits',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const citationCheck = verifyPlaybookFindingsCitations(rawInput.findings);
    if (!citationCheck.ok) {
      return {
        ok: false,
        status: 400,
        code: citationCheck.code,
        message: `Strict bbox citation required for every risk finding; uncited clauses: ${citationCheck.uncitedClauseIds.join(', ')}`,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const initialStatus = citationCheck.highSeverityCount > 0 ? 'LEGAL_REVIEW_REQUIRED' : 'RISK_AUDITED';
    const withinAuditSla = rawInput.auditLatencyMs < 4000;

    const requestHash = computePayloadHash({
      envelopeId: rawInput.envelopeId,
      playbookId: rawInput.playbookId,
      findings: rawInput.findings,
    });

    const citationDigestHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.envelopeId}:${rawInput.playbookId}:${requestHash}`,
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
      type: F47_EVENT_TYPE,
      source: '/api/v2/documenso/playbook-risk-copilot',
      subject: `${rawInput.envelopeId}:${rawInput.playbookId}`,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        envelopeId: rawInput.envelopeId,
        riskScore: citationCheck.riskScore,
        highSeverityCount: citationCheck.highSeverityCount,
        withinAuditSla,
        citationDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F47PayloadState = {
      envelopeId: rawInput.envelopeId,
      playbookId: rawInput.playbookId,
      pageCount: rawInput.pageCount,
      riskScore: citationCheck.riskScore,
      highSeverityCount: citationCheck.highSeverityCount,
      allFindingsCited: true,
      withinAuditSla,
      citationDigestHex,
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
          message: 'Idempotency-Key was already used with a different playbook risk audit payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F47PayloadState>;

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

  const getRiskAudit = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F47ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Playbook risk audit not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F47PayloadState>;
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

  const listRiskAudits = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F47ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateRiskAudit = async (
    principal: ProdPrincipal,
    id: string,
    input: F47UpdateInput,
  ): Promise<
    F47ServiceResult<{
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
        message: 'Playbook risk audit not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F47PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F47_EVENT_TYPE,
      source: '/api/v2/documenso/playbook-risk-copilot',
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

    const nextPayload: F47PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the playbook risk audit and retry'
            : 'Playbook risk audit not found',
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

  const deleteRiskAudit = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F47ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Playbook risk audit not found or already deleted',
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

  const formatSseForRiskAudit = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F47ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getRiskAudit(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F47PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F47_EVENT_TYPE,
        source: '/api/v2/documenso/playbook-risk-copilot',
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
    createRiskAudit,
    getRiskAudit,
    listRiskAudits,
    updateRiskAudit,
    deleteRiskAudit,
    formatSseForRiskAudit,
  };
};
