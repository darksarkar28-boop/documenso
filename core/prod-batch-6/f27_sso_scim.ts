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

export const F27_FEATURE_CODE = 'R33-F27';
export const F27_EVENT_TYPE = 'com.signet.r33.sso_saml_oidc_scim_immutable_audit_log.v1';

export const f27ScimGroupMappingSchema = z.object({
  scimGroupId: z.string().min(1).max(128),
  displayName: z.string().min(1).max(128),
  targetRebacRelation: z.enum(['owner', 'admin', 'manager', 'member', 'viewer']),
  memberSubjects: z.array(z.string().min(3).max(160)).min(1).max(100),
});

export const f27CreateSchema = z.object({
  idpProtocol: z.enum(['SAML_2_0', 'OIDC_PKCE']),
  idpIssuerUrl: z.string().url().max(256),
  scimSyncBatchId: z.string().min(1).max(128),
  groupMappings: z.array(f27ScimGroupMappingSchema).min(1).max(25),
  propagationLatencyMs: z.number().nonnegative().default(22),
});

export const f27UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['SYNCED', 'DEPROVISIONING', 'SUSPENDED', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F27CreateInput = z.infer<typeof f27CreateSchema>;
export type F27UpdateInput = z.infer<typeof f27UpdateSchema>;

export type F27RebacTuple = {
  subject: string;
  relation: string;
  object: string;
};

export type F27PayloadState = {
  idpProtocol: F27CreateInput['idpProtocol'];
  idpIssuerUrl: string;
  scimSyncBatchId: string;
  generatedTuples: F27RebacTuple[];
  propagationLatencyMs: number;
  withinSla: boolean;
  scimAttestationHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F27ServiceResult<TData> =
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

export const mapScimGroupsToRebacTuples = (
  tenantId: string,
  groupMappings: readonly z.infer<typeof f27ScimGroupMappingSchema>[],
): { ok: true; tuples: F27RebacTuple[] } | { ok: false; invalidSubject: string } => {
  const tuples: F27RebacTuple[] = [];
  const expectedPrefix = `${tenantId}:`;

  for (const mapping of groupMappings) {
    for (const subject of mapping.memberSubjects) {
      if (!subject.startsWith(expectedPrefix)) {
        return {
          ok: false,
          invalidSubject: subject,
        };
      }

      tuples.push({
        subject,
        relation: mapping.targetRebacRelation,
        object: `tenant:${tenantId}:group:${mapping.scimGroupId}`,
      });
    }
  }

  tuples.sort((a, b) =>
    `${a.subject}|${a.relation}|${a.object}`.localeCompare(`${b.subject}|${b.relation}|${b.object}`),
  );

  return {
    ok: true,
    tuples,
  };
};

export const createF27SsoScimService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createScimSync = async (
    principal: ProdPrincipal,
    rawInput: F27CreateInput,
    idempotencyKey: string,
  ): Promise<
    F27ServiceResult<{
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
        message: 'SSO/SCIM sync service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for SSO/SCIM sync',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const mapped = mapScimGroupsToRebacTuples(principal.tenantId, rawInput.groupMappings);
    if (!mapped.ok) {
      return {
        ok: false,
        status: 403,
        code: 'CROSS_TENANT_SCIM_SUBJECT_DENIED',
        message: `SCIM subject "${mapped.invalidSubject}" violates authenticated tenant prefix "${principal.tenantId}:"`,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const withinSla = rawInput.propagationLatencyMs < 50;
    const requestHash = computePayloadHash({
      idpProtocol: rawInput.idpProtocol,
      idpIssuerUrl: rawInput.idpIssuerUrl,
      scimSyncBatchId: rawInput.scimSyncBatchId,
      generatedTuples: mapped.tuples,
    });

    const scimAttestationHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.scimSyncBatchId}:${requestHash}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'SYNCED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F27_EVENT_TYPE,
      source: '/api/v2/documenso/sso-scim',
      subject: rawInput.scimSyncBatchId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idpProtocol: rawInput.idpProtocol,
        tupleCount: mapped.tuples.length,
        withinSla,
        scimAttestationHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F27PayloadState = {
      idpProtocol: rawInput.idpProtocol,
      idpIssuerUrl: rawInput.idpIssuerUrl,
      scimSyncBatchId: rawInput.scimSyncBatchId,
      generatedTuples: mapped.tuples,
      propagationLatencyMs: rawInput.propagationLatencyMs,
      withinSla,
      scimAttestationHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'SYNCED',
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
          message: 'Idempotency-Key was already used with a different SCIM sync payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F27PayloadState>;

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

  const getScimSync = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F27ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'SCIM sync record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F27PayloadState>;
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

  const listScimSyncs = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F27ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateScimSync = async (
    principal: ProdPrincipal,
    id: string,
    input: F27UpdateInput,
  ): Promise<
    F27ServiceResult<{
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
        message: 'SCIM sync record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F27PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F27_EVENT_TYPE,
      source: '/api/v2/documenso/sso-scim',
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

    const nextPayload: F27PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the SCIM sync record and retry'
            : 'SCIM sync record not found',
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

  const deleteScimSync = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F27ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'SCIM sync record not found or already deleted',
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

  const formatSseForScimSync = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F27ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getScimSync(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F27PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F27_EVENT_TYPE,
        source: '/api/v2/documenso/sso-scim',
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
    createScimSync,
    getScimSync,
    listScimSyncs,
    updateScimSync,
    deleteScimSync,
    formatSseForScimSync,
  };
};
