import { createHash } from 'node:crypto';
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

export const F61_FEATURE_CODE = 'R33-F61';
export const F61_EVENT_TYPE = 'com.signet.r33.approved_clause_library_assembly.v1';

const CLAUSE_CATEGORIES = [
  'CONFIDENTIALITY',
  'LIMITATION_OF_LIABILITY',
  'INDEMNITY',
  'GOVERNING_LAW',
  'DATA_PRIVACY',
] as const;

export const f61ClauseItemSchema = z.object({
  clauseId: z.string().min(2).max(64),
  category: z.enum(CLAUSE_CATEGORIES),
  versionTag: z.string().min(1).max(32),
  approvalStatus: z.enum(['APPROVED', 'DRAFT', 'DEPRECATED']),
  bodyText: z.string().min(5).max(8192),
});

export const f61CreateSchema = z.object({
  envelopeId: z.string().min(2).max(128),
  requiredCategories: z.array(z.enum(CLAUSE_CATEGORIES)).min(1).max(5),
  clauses: z.array(f61ClauseItemSchema).min(1).max(30),
});

export const f61UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['ASSEMBLED_APPROVED', 'LOCKED_FOR_SIGNING', 'SUPERSEDED', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F61ClauseCategory = (typeof CLAUSE_CATEGORIES)[number];
export type F61ClauseItem = z.infer<typeof f61ClauseItemSchema>;
export type F61CreateInput = z.infer<typeof f61CreateSchema>;
export type F61UpdateInput = z.infer<typeof f61UpdateSchema>;

export type F61ValidationResult =
  | {
      ok: true;
      assembledSha256Hex: string;
      clauseCount: number;
    }
  | {
      ok: false;
      status: 400 | 403;
      code: 'UNAPPROVED_CLAUSE_DETECTED' | 'MISSING_REQUIRED_CLAUSE_CATEGORY';
      message: string;
    };

export type F61PayloadState = {
  envelopeId: string;
  requiredCategories: F61ClauseCategory[];
  clauses: F61ClauseItem[];
  assembledSha256Hex: string;
  clauseCount: number;
  assemblyDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F61ServiceResult<TData> =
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

export const validateClauseAssembly = (
  requiredCategories: readonly F61ClauseCategory[],
  clauses: readonly F61ClauseItem[],
): F61ValidationResult => {
  for (const clause of clauses) {
    if (clause.approvalStatus !== 'APPROVED') {
      return {
        ok: false,
        status: 403,
        code: 'UNAPPROVED_CLAUSE_DETECTED',
        message: `Clause ${clause.clauseId} (${clause.versionTag}) has status ${clause.approvalStatus}; only APPROVED clauses may be assembled`,
      };
    }
  }

  const presentCategories = new Set<F61ClauseCategory>(clauses.map((clause) => clause.category));
  const missingCategories = requiredCategories.filter((category) => !presentCategories.has(category));

  if (missingCategories.length > 0) {
    return {
      ok: false,
      status: 400,
      code: 'MISSING_REQUIRED_CLAUSE_CATEGORY',
      message: `Missing required clause categories: ${missingCategories.join(', ')}`,
    };
  }

  const canonical = [...clauses]
    .sort((a, b) => {
      const catCmp = a.category.localeCompare(b.category);
      if (catCmp !== 0) {
        return catCmp;
      }

      const idCmp = a.clauseId.localeCompare(b.clauseId);
      if (idCmp !== 0) {
        return idCmp;
      }

      return a.versionTag.localeCompare(b.versionTag);
    })
    .map((clause) => `${clause.clauseId}:${clause.category}:${clause.versionTag}:${clause.bodyText}`)
    .join('\n---\n');

  const assembledSha256Hex = createHash('sha256').update(canonical, 'utf8').digest('hex');

  return {
    ok: true,
    assembledSha256Hex,
    clauseCount: clauses.length,
  };
};

export const createF61ClauseAssemblyService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createClauseAssembly = async (
    principal: ProdPrincipal,
    rawInput: F61CreateInput,
    idempotencyKey: string,
  ): Promise<
    F61ServiceResult<{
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
        message: 'Approved clause library & assembly is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for clause library assembly',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const validated = validateClauseAssembly(rawInput.requiredCategories, rawInput.clauses);
    if (!validated.ok) {
      return {
        ok: false,
        status: validated.status,
        code: validated.code,
        message: validated.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const initialStatus = 'ASSEMBLED_APPROVED';
    const requestHash = computePayloadHash({
      envelopeId: rawInput.envelopeId,
      requiredCategories: rawInput.requiredCategories,
      clauses: rawInput.clauses,
    });

    const assemblyDigestHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.envelopeId}:${validated.assembledSha256Hex}:${validated.clauseCount}`,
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
      type: F61_EVENT_TYPE,
      source: '/api/v2/documenso/clause-library-assembly',
      subject: rawInput.envelopeId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        envelopeId: rawInput.envelopeId,
        clauseCount: validated.clauseCount,
        assembledSha256Hex: validated.assembledSha256Hex,
        assemblyDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F61PayloadState = {
      envelopeId: rawInput.envelopeId,
      requiredCategories: rawInput.requiredCategories,
      clauses: rawInput.clauses,
      assembledSha256Hex: validated.assembledSha256Hex,
      clauseCount: validated.clauseCount,
      assemblyDigestHex,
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
          message: 'Idempotency-Key was already used with a different clause assembly payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F61PayloadState>;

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

  const getClauseAssembly = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F61ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Clause assembly not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F61PayloadState>;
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

  const listClauseAssemblies = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F61ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateClauseAssembly = async (
    principal: ProdPrincipal,
    id: string,
    input: F61UpdateInput,
  ): Promise<
    F61ServiceResult<{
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
        message: 'Clause assembly not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F61PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F61_EVENT_TYPE,
      source: '/api/v2/documenso/clause-library-assembly',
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

    const nextPayload: F61PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the clause assembly and retry'
            : 'Clause assembly not found',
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

  const deleteClauseAssembly = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F61ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Clause assembly not found or already deleted',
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

  const formatSseForClauseAssembly = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F61ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getClauseAssembly(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F61PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F61_EVENT_TYPE,
        source: '/api/v2/documenso/clause-library-assembly',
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
    createClauseAssembly,
    getClauseAssembly,
    listClauseAssemblies,
    updateClauseAssembly,
    deleteClauseAssembly,
    formatSseForClauseAssembly,
  };
};
