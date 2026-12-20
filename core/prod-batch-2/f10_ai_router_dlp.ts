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

export const F10_FEATURE_CODE = 'R33-F10';
export const F10_EVENT_TYPE = 'com.signet.r33.r38_unified_ai_router_dlp_guardrails.v1';

export const f10CandidateModelSchema = z.object({
  provider: z.enum(['openai', 'anthropic', 'google', 'local_vllm']),
  modelId: z.string().min(1).max(128),
  costPer1kTokensUsd: z.number().nonnegative(),
  expectedLatencyMs: z.number().positive(),
  qualityScore: z.number().min(0).max(1),
});

export const f10CreateSchema = z.object({
  taskType: z.enum(['clause_extraction', 'summary', 'field_detection', 'risk_review']),
  promptText: z.string().min(1).max(16_384),
  maxCostPer1kTokensUsd: z.number().nonnegative().default(0.02),
  maxLatencyMs: z.number().positive().default(1500),
  enforceDlpRedaction: z.boolean().default(true),
  candidates: z.array(f10CandidateModelSchema).min(1).max(16),
});

export const f10UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['ROUTED', 'DLP_REDACTED', 'FALLBACK_USED', 'BLOCKED_DLP', 'COMPLETED']),
  note: z.string().max(512).optional(),
});

export type F10CreateInput = z.infer<typeof f10CreateSchema>;
export type F10UpdateInput = z.infer<typeof f10UpdateSchema>;

export type DlpScanResult = {
  redactedText: string;
  findings: Array<{ category: 'SSN' | 'EMAIL' | 'API_KEY' | 'CREDIT_CARD'; count: number }>;
  totalRedactions: number;
};

export type F10PayloadState = {
  taskType: F10CreateInput['taskType'];
  selectedModel: z.infer<typeof f10CandidateModelSchema> | null;
  paretoScore: number;
  usedFallback: boolean;
  dlpSummary: {
    redactedPreviewHash: string;
    findings: DlpScanResult['findings'];
    totalRedactions: number;
  };
  traceProofHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F10ServiceResult<TData> =
  | {
      ok: true;
      status: 200 | 201;
      data: TData;
      latencyMs: number;
    }
  | {
      ok: false;
      status: 400 | 404 | 409 | 422 | 429 | 503;
      code: string;
      message: string;
      latencyMs: number;
    };

const SSN_REGEX = /\b\d{3}-\d{2}-\d{4}\b/g;
const EMAIL_REGEX = /\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/g;
const API_KEY_REGEX = /\b(?:sk-[a-zA-Z0-9]{16,}|api_[a-zA-Z0-9_]{12,}|AKIA[0-9A-Z]{16})\b/g;
const CARD_REGEX = /\b(?:\d[ -]*?){13,16}\b/g;

export const scanAndRedactDlp = (input: string): DlpScanResult => {
  const findings: DlpScanResult['findings'] = [];
  let redactedText = input;

  const applyRule = (regex: RegExp, category: DlpScanResult['findings'][number]['category'], token: string) => {
    let count = 0;
    redactedText = redactedText.replace(regex, () => {
      count += 1;
      return token;
    });
    if (count > 0) {
      findings.push({ category, count });
    }
  };

  applyRule(API_KEY_REGEX, 'API_KEY', '[REDACTED_API_KEY]');
  applyRule(SSN_REGEX, 'SSN', '[REDACTED_SSN]');
  applyRule(EMAIL_REGEX, 'EMAIL', '[REDACTED_EMAIL]');
  applyRule(CARD_REGEX, 'CREDIT_CARD', '[REDACTED_CARD]');

  const totalRedactions = findings.reduce((acc, item) => acc + item.count, 0);

  return {
    redactedText,
    findings,
    totalRedactions,
  };
};

export const selectParetoModel = (
  candidates: F10CreateInput['candidates'],
  constraints: { maxCostPer1kTokensUsd: number; maxLatencyMs: number },
): {
  selected: z.infer<typeof f10CandidateModelSchema> | null;
  paretoScore: number;
  usedFallback: boolean;
} => {
  const eligible = candidates.filter(
    (c) => c.costPer1kTokensUsd <= constraints.maxCostPer1kTokensUsd && c.expectedLatencyMs <= constraints.maxLatencyMs,
  );

  const pool = eligible.length > 0 ? eligible : candidates;
  const usedFallback = eligible.length === 0;

  let best = pool[0] ?? null;
  let bestScore = -1;

  for (const model of pool) {
    const costScore = 1 / (1 + model.costPer1kTokensUsd * 100);
    const latencyScore = 1 / (1 + model.expectedLatencyMs / 1000);
    const score = Number((model.qualityScore * 0.55 + latencyScore * 0.25 + costScore * 0.2).toFixed(6));

    if (score > bestScore) {
      bestScore = score;
      best = model;
    }
  }

  return {
    selected: best,
    paretoScore: Math.max(0, bestScore),
    usedFallback,
  };
};

export const createF10AiRouterDlpService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createTrace = async (
    principal: ProdPrincipal,
    rawInput: F10CreateInput,
    idempotencyKey: string,
  ): Promise<
    F10ServiceResult<{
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
        message: 'AI router circuit breaker is open; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for AI router traces',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const dlp = scanAndRedactDlp(rawInput.promptText);
    if (!rawInput.enforceDlpRedaction && dlp.totalRedactions > 0) {
      return {
        ok: false,
        status: 422,
        code: 'DLP_POLICY_VIOLATION',
        message: 'Unredacted sensitive content rejected when enforceDlpRedaction is disabled',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const routing = selectParetoModel(rawInput.candidates, {
      maxCostPer1kTokensUsd: rawInput.maxCostPer1kTokensUsd,
      maxLatencyMs: rawInput.maxLatencyMs,
    });

    const sanitizedHashInput = {
      taskType: rawInput.taskType,
      redactedPromptHash: computePayloadHash(dlp.redactedText),
      maxCostPer1kTokensUsd: rawInput.maxCostPer1kTokensUsd,
      maxLatencyMs: rawInput.maxLatencyMs,
      enforceDlpRedaction: rawInput.enforceDlpRedaction,
      candidates: rawInput.candidates,
    };
    const requestHash = computePayloadHash(sanitizedHashInput);
    const traceProofHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.taskType}:${routing.selected?.modelId ?? 'none'}:${requestHash}`,
      deps.getSigningSecret(),
    );

    const status = routing.usedFallback ? 'FALLBACK_USED' : dlp.totalRedactions > 0 ? 'DLP_REDACTED' : 'ROUTED';
    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: status,
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F10_EVENT_TYPE,
      source: '/api/v2/documenso/ai-router-dlp',
      subject: rawInput.taskType,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        selectedModelId: routing.selected?.modelId ?? null,
        paretoScore: routing.paretoScore,
        usedFallback: routing.usedFallback,
        totalRedactions: dlp.totalRedactions,
        traceProofHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F10PayloadState = {
      taskType: rawInput.taskType,
      selectedModel: routing.selected,
      paretoScore: routing.paretoScore,
      usedFallback: routing.usedFallback,
      dlpSummary: {
        redactedPreviewHash: sanitizedHashInput.redactedPromptHash,
        findings: dlp.findings,
        totalRedactions: dlp.totalRedactions,
      },
      traceProofHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status,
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
          message: 'Idempotency-Key was already used with a different AI router request',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F10PayloadState>;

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

  const getTrace = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F10ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'AI routing trace not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F10PayloadState>;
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

  const listTraces = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F10ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateTrace = async (
    principal: ProdPrincipal,
    id: string,
    input: F10UpdateInput,
  ): Promise<
    F10ServiceResult<{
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
        message: 'AI routing trace not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F10PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F10_EVENT_TYPE,
      source: '/api/v2/documenso/ai-router-dlp',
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

    const nextPayload: F10PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the trace and retry'
            : 'AI routing trace not found',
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

  const deleteTrace = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F10ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'AI routing trace not found or already deleted',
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

  const formatSseForTrace = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F10ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getTrace(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F10PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F10_EVENT_TYPE,
        source: '/api/v2/documenso/ai-router-dlp',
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
    createTrace,
    getTrace,
    listTraces,
    updateTrace,
    deleteTrace,
    formatSseForTrace,
  };
};
