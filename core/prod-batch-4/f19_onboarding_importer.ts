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

export const F19_FEATURE_CODE = 'R33-F19';
export const F19_EVENT_TYPE = 'com.signet.r33.zero_friction_importer_interactive_templates.v1';

const ONBOARDING_STEP_ORDER = ['UPLOAD', 'MAP_FIELDS', 'ADD_RECIPIENTS', 'PREVIEW', 'PUBLISH'] as const;

export const f19SourceProviderSchema = z.enum(['docusign', 'hellosign', 'adobe_sign', 'pdf_upload']);

export const f19OnboardingStepSchema = z.enum(ONBOARDING_STEP_ORDER);

export const f19ImportedFieldSchema = z.object({
  sourceFieldType: z.string().min(1).max(64),
  label: z.string().min(1).max(128),
  page: z.number().int().min(1),
  required: z.boolean(),
});

export const f19CreateSchema = z.object({
  sourceProvider: f19SourceProviderSchema,
  templateTitle: z.string().min(1).max(160),
  completedSteps: z.array(f19OnboardingStepSchema).default(['UPLOAD']),
  importedFields: z.array(f19ImportedFieldSchema).min(1).max(100),
});

export const f19UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['IMPORTED', 'MAPPING', 'READY', 'PUBLISHED', 'ARCHIVED']),
  completedSteps: z.array(f19OnboardingStepSchema).optional(),
  note: z.string().max(512).optional(),
});

export type F19SourceProvider = z.infer<typeof f19SourceProviderSchema>;
export type F19OnboardingStep = z.infer<typeof f19OnboardingStepSchema>;
export type F19ImportedField = z.infer<typeof f19ImportedFieldSchema>;
export type F19CreateInput = z.infer<typeof f19CreateSchema>;
export type F19UpdateInput = z.infer<typeof f19UpdateSchema>;

export type F19NormalizedFieldType = 'SIGNATURE' | 'DATE' | 'TEXT';

export type F19NormalizedField = {
  sourceProvider: F19SourceProvider;
  sourceFieldType: string;
  normalizedType: F19NormalizedFieldType;
  label: string;
  page: number;
  required: boolean;
};

export type F19OnboardingProgress = {
  progressPct: number;
  completedSteps: F19OnboardingStep[];
  nextRecommendedStep: F19OnboardingStep | null;
};

export type F19PayloadState = {
  sourceProvider: F19SourceProvider;
  templateTitle: string;
  normalizedFields: F19NormalizedField[];
  completedSteps: F19OnboardingStep[];
  progressPct: number;
  nextRecommendedStep: F19OnboardingStep | null;
  manifestSignatureHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F19ServiceResult<TData> =
  | {
      ok: true;
      status: 200 | 201;
      data: TData;
      latencyMs: number;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409 | 422 | 429 | 503;
      code: string;
      message: string;
      latencyMs: number;
    };

const mapLegacyFieldType = (sourceFieldType: string): F19NormalizedFieldType => {
  const normalized = sourceFieldType.trim().toLowerCase();

  if (normalized === 'signheretabs' || normalized === 'sig' || normalized === 'signature') {
    return 'SIGNATURE';
  }

  if (normalized === 'datesignedtabs' || normalized === 'date') {
    return 'DATE';
  }

  if (normalized === 'texttabs' || normalized === 'text') {
    return 'TEXT';
  }

  return 'TEXT';
};

export const normalizeImportedFields = (
  sourceProvider: F19SourceProvider,
  importedFields: readonly F19ImportedField[],
): F19NormalizedField[] => {
  return importedFields.map((field) => ({
    sourceProvider,
    sourceFieldType: field.sourceFieldType,
    normalizedType: mapLegacyFieldType(field.sourceFieldType),
    label: field.label,
    page: field.page,
    required: field.required,
  }));
};

export const computeOnboardingProgressPct = (completedSteps: readonly F19OnboardingStep[]): F19OnboardingProgress => {
  const uniqueSet = new Set<F19OnboardingStep>(completedSteps);
  const orderedCompleted = ONBOARDING_STEP_ORDER.filter((step) => uniqueSet.has(step));
  const progressPct = Math.round((orderedCompleted.length / ONBOARDING_STEP_ORDER.length) * 100);
  const nextRecommendedStep = ONBOARDING_STEP_ORDER.find((step) => !uniqueSet.has(step)) ?? null;

  return {
    progressPct,
    completedSteps: orderedCompleted,
    nextRecommendedStep,
  };
};

export const createF19OnboardingImporterService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createImportSession = async (
    principal: ProdPrincipal,
    rawInput: F19CreateInput,
    idempotencyKey: string,
  ): Promise<
    F19ServiceResult<{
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
        message: 'Onboarding importer circuit breaker is open; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for template import sessions',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const normalizedFields = normalizeImportedFields(rawInput.sourceProvider, rawInput.importedFields);
    const progress = computeOnboardingProgressPct(rawInput.completedSteps);
    const initialStatus = progress.progressPct === 100 ? 'READY' : 'IMPORTED';

    const requestHash = computePayloadHash(rawInput);
    const manifestSignatureHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.sourceProvider}:${rawInput.templateTitle}:${requestHash}`,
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
      type: F19_EVENT_TYPE,
      source: '/api/v2/documenso/onboarding-importer',
      subject: rawInput.templateTitle,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        sourceProvider: rawInput.sourceProvider,
        templateTitle: rawInput.templateTitle,
        fieldCount: normalizedFields.length,
        progressPct: progress.progressPct,
        nextRecommendedStep: progress.nextRecommendedStep,
        status: initialStatus,
        manifestSignatureHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F19PayloadState = {
      sourceProvider: rawInput.sourceProvider,
      templateTitle: rawInput.templateTitle,
      normalizedFields,
      completedSteps: progress.completedSteps,
      progressPct: progress.progressPct,
      nextRecommendedStep: progress.nextRecommendedStep,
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
          message: 'Idempotency-Key was already used with a different import session payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F19PayloadState>;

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

  const getImportSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F19ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Import session not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F19PayloadState>;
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

  const listImportSessions = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F19ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateImportSession = async (
    principal: ProdPrincipal,
    id: string,
    input: F19UpdateInput,
  ): Promise<
    F19ServiceResult<{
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
        message: 'Import session not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F19PayloadState;
    const progress = computeOnboardingProgressPct(input.completedSteps ?? prevPayload.completedSteps ?? []);
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F19_EVENT_TYPE,
      source: '/api/v2/documenso/onboarding-importer',
      subject: existing.id,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        fromStatus: existing.status,
        toStatus: input.status,
        progressPct: progress.progressPct,
        nextRecommendedStep: progress.nextRecommendedStep,
        version: input.expectedVersion + 1,
        auditChecksum: nextAuditChecksum,
      },
    });

    const nextPayload: F19PayloadState = {
      ...prevPayload,
      completedSteps: progress.completedSteps,
      progressPct: progress.progressPct,
      nextRecommendedStep: progress.nextRecommendedStep,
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
            ? 'Optimistic lock version mismatch; refresh the import session and retry'
            : 'Import session not found',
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

  const deleteImportSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F19ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Import session not found or already deleted',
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

  const formatSseForImportSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F19ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getImportSession(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F19PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F19_EVENT_TYPE,
        source: '/api/v2/documenso/onboarding-importer',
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
    createImportSession,
    getImportSession,
    listImportSessions,
    updateImportSession,
    deleteImportSession,
    formatSseForImportSession,
  };
};
