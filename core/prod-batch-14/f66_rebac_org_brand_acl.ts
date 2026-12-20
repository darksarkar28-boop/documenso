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
  type DagNodeInput,
  formatCloudEventSse,
  hmacSha256Hex,
  measureServerLatencyMs,
  validateBoundedDag,
  verifyAuditChain,
} from '../prod-batch-1/shared_primitives';
import type { ProdPrincipal } from '../prod-foundation/prod_auth_guard';

export const F66_FEATURE_CODE = 'R33-F66';
export const F66_EVENT_TYPE = 'com.signet.r33.r22_rebac_org_subsidiary_brand_acl.v1';

export const f66HierarchyEdgeSchema = z.object({
  from: z.string().min(2).max(64),
  to: z.string().min(2).max(64),
});

export const f66CreateSchema = z.object({
  orgId: z.string().min(2).max(64),
  brandId: z.string().min(2).max(64),
  nodes: z.array(z.string().min(2).max(64)).min(1).max(50),
  hierarchyEdges: z.array(f66HierarchyEdgeSchema).max(100),
  allowCrossOrgWildcard: z.boolean().default(false),
  relationTuple: z.enum(['ORG_ADMIN', 'SUBSIDIARY_MANAGER', 'BRAND_OPERATOR', 'AUDITOR']),
});

export const f66UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['ACL_ACTIVE', 'REVIEW_PENDING', 'REVOKED', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F66HierarchyEdge = z.infer<typeof f66HierarchyEdgeSchema>;
export type F66CreateInput = z.infer<typeof f66CreateSchema>;
export type F66UpdateInput = z.infer<typeof f66UpdateSchema>;

export type F66PayloadState = {
  orgId: string;
  brandId: string;
  nodes: string[];
  hierarchyEdges: F66HierarchyEdge[];
  topologicalOrder: string[];
  allowCrossOrgWildcard: false;
  relationTuple: F66CreateInput['relationTuple'];
  aclPolicyDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F66ServiceResult<TData> =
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

export const validateRebacHierarchyAndPolicy = (input: {
  nodes: readonly string[];
  hierarchyEdges: readonly F66HierarchyEdge[];
  allowCrossOrgWildcard: boolean;
}): { ok: true; topologicalOrder: string[] } | { ok: false; status: 400 | 403; code: string; message: string } => {
  if (input.allowCrossOrgWildcard === true) {
    return {
      ok: false,
      status: 403,
      code: 'CROSS_ORG_WILDCARD_FORBIDDEN',
      message: 'Cross-organization wildcard ACL grants are strictly forbidden',
    };
  }

  const nodeSet = new Set(input.nodes);
  const depsByNode = new Map<string, string[]>();

  for (const nodeId of input.nodes) {
    depsByNode.set(nodeId, []);
  }

  for (const edge of input.hierarchyEdges) {
    if (!nodeSet.has(edge.from) || !nodeSet.has(edge.to)) {
      return {
        ok: false,
        status: 400,
        code: 'REBAC_HIERARCHY_INVALID_REFERENCE',
        message: `Hierarchy edge (${edge.from} -> ${edge.to}) references a node outside the declared nodes list`,
      };
    }
    depsByNode.get(edge.to)?.push(edge.from);
  }

  const dagNodes: DagNodeInput[] = input.nodes.map((nodeId) => ({
    id: nodeId,
    dependsOn: depsByNode.get(nodeId) ?? [],
  }));

  const dagResult = validateBoundedDag(dagNodes, {
    maxNodes: 50,
    maxDepth: 50,
    maxEdges: 100,
  });

  if (!dagResult.ok) {
    return {
      ok: false,
      status: 400,
      code: dagResult.code === 'DAG_CYCLE_DETECTED' ? 'REBAC_HIERARCHY_CYCLE_DETECTED' : dagResult.code,
      message:
        dagResult.code === 'DAG_CYCLE_DETECTED'
          ? 'ReBAC org/subsidiary/brand hierarchy contains a cycle and failed topological validation'
          : dagResult.message,
    };
  }

  return {
    ok: true,
    topologicalOrder: dagResult.orderedIds,
  };
};

export const createF66RebacAclService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createRebacAcl = async (
    principal: ProdPrincipal,
    rawInput: F66CreateInput,
    idempotencyKey: string,
  ): Promise<
    F66ServiceResult<{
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
        message: 'ReBAC org/brand ACL service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for ReBAC org/brand ACL service',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const policyCheck = validateRebacHierarchyAndPolicy({
      nodes: rawInput.nodes,
      hierarchyEdges: rawInput.hierarchyEdges,
      allowCrossOrgWildcard: rawInput.allowCrossOrgWildcard,
    });
    if (!policyCheck.ok) {
      return {
        ok: false,
        status: policyCheck.status,
        code: policyCheck.code,
        message: policyCheck.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const requestHash = computePayloadHash(rawInput);
    const aclPolicyDigestHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.orgId}:${rawInput.brandId}:${rawInput.relationTuple}:${policyCheck.topologicalOrder.join(',')}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'ACL_ACTIVE',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F66_EVENT_TYPE,
      source: '/api/v2/documenso/rebac-org-brand-acl',
      subject: `${rawInput.orgId}:${rawInput.brandId}`,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        orgId: rawInput.orgId,
        brandId: rawInput.brandId,
        relationTuple: rawInput.relationTuple,
        topologicalOrder: policyCheck.topologicalOrder,
        aclPolicyDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F66PayloadState = {
      orgId: rawInput.orgId,
      brandId: rawInput.brandId,
      nodes: [...rawInput.nodes],
      hierarchyEdges: [...rawInput.hierarchyEdges],
      topologicalOrder: policyCheck.topologicalOrder,
      allowCrossOrgWildcard: false,
      relationTuple: rawInput.relationTuple,
      aclPolicyDigestHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'ACL_ACTIVE',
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
          message: 'Idempotency-Key was already used with a different ReBAC ACL payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F66PayloadState>;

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

  const getRebacAcl = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F66ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'ReBAC org/brand ACL not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F66PayloadState>;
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

  const listRebacAcls = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F66ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateRebacAcl = async (
    principal: ProdPrincipal,
    id: string,
    input: F66UpdateInput,
  ): Promise<
    F66ServiceResult<{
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
        message: 'ReBAC org/brand ACL not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F66PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F66_EVENT_TYPE,
      source: '/api/v2/documenso/rebac-org-brand-acl',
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

    const nextPayload: F66PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the ReBAC ACL and retry'
            : 'ReBAC org/brand ACL not found',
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

  const deleteRebacAcl = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F66ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'ReBAC org/brand ACL not found or already deleted',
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

  const formatSseForRebacAcl = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F66ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getRebacAcl(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F66PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F66_EVENT_TYPE,
        source: '/api/v2/documenso/rebac-org-brand-acl',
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
    createRebacAcl,
    getRebacAcl,
    listRebacAcls,
    updateRebacAcl,
    deleteRebacAcl,
    formatSseForRebacAcl,
  };
};
