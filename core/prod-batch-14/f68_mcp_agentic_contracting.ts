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

export const F68_FEATURE_CODE = 'R33-F68';
export const F68_EVENT_TYPE = 'com.signet.r33.mcp_server_for_agentic_contracting.v1';

export const F68_ALLOWED_MCP_TOOLS = [
  'list_templates',
  'draft_envelope',
  'check_status',
  'extract_obligations',
  'send_binding_envelope',
] as const;

export const f68CreateSchema = z.object({
  agentClientId: z.string().min(2).max(128),
  mcpToolName: z.string().min(2).max(64),
  targetEnvelopeId: z.string().min(2).max(128),
  humanApprovalTokenHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  dryRun: z.boolean().default(false),
});

export const f68UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['MCP_EXECUTED', 'AWAITING_HUMAN_APPROVAL', 'BLOCKED', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F68CreateInput = z.infer<typeof f68CreateSchema>;
export type F68UpdateInput = z.infer<typeof f68UpdateSchema>;

export type F68PayloadState = {
  agentClientId: string;
  mcpToolName: string;
  targetEnvelopeId: string;
  humanApprovalTokenHash?: string;
  dryRun: boolean;
  mcpReceiptDigestHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F68ServiceResult<TData> =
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

export const validateMcpToolPolicy = (input: {
  mcpToolName: string;
  dryRun: boolean;
  humanApprovalTokenHash?: string;
}): { ok: true } | { ok: false; status: 403; code: string; message: string } => {
  if (!(F68_ALLOWED_MCP_TOOLS as readonly string[]).includes(input.mcpToolName)) {
    return {
      ok: false,
      status: 403,
      code: 'MCP_TOOL_NOT_ALLOWLISTED',
      message: `MCP tool ${input.mcpToolName} is not allowlisted; permitted tools: ${F68_ALLOWED_MCP_TOOLS.join(', ')}`,
    };
  }

  if (input.mcpToolName === 'send_binding_envelope' && !input.dryRun && !input.humanApprovalTokenHash) {
    return {
      ok: false,
      status: 403,
      code: 'HUMAN_APPROVAL_REQUIRED_FOR_BINDING_SEND',
      message: 'A verified human approval token hash is required to execute send_binding_envelope when dryRun is false',
    };
  }

  return { ok: true };
};

export const createF68McpContractingService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createMcpSession = async (
    principal: ProdPrincipal,
    rawInput: F68CreateInput,
    idempotencyKey: string,
  ): Promise<
    F68ServiceResult<{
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
        message: 'MCP server for agentic contracting is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for MCP server for agentic contracting',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const policyCheck = validateMcpToolPolicy({
      mcpToolName: rawInput.mcpToolName,
      dryRun: rawInput.dryRun,
      humanApprovalTokenHash: rawInput.humanApprovalTokenHash,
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
    const mcpReceiptDigestHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.agentClientId}:${rawInput.mcpToolName}:${rawInput.targetEnvelopeId}:${String(rawInput.dryRun)}:${rawInput.humanApprovalTokenHash ?? ''}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'MCP_EXECUTED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F68_EVENT_TYPE,
      source: '/api/v2/documenso/mcp-agentic-contracting',
      subject: rawInput.targetEnvelopeId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        agentClientId: rawInput.agentClientId,
        mcpToolName: rawInput.mcpToolName,
        targetEnvelopeId: rawInput.targetEnvelopeId,
        dryRun: rawInput.dryRun,
        mcpReceiptDigestHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F68PayloadState = {
      agentClientId: rawInput.agentClientId,
      mcpToolName: rawInput.mcpToolName,
      targetEnvelopeId: rawInput.targetEnvelopeId,
      humanApprovalTokenHash: rawInput.humanApprovalTokenHash,
      dryRun: rawInput.dryRun,
      mcpReceiptDigestHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'MCP_EXECUTED',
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
          message: 'Idempotency-Key was already used with a different MCP session payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F68PayloadState>;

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

  const getMcpSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F68ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'MCP contracting session not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F68PayloadState>;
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

  const listMcpSessions = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F68ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateMcpSession = async (
    principal: ProdPrincipal,
    id: string,
    input: F68UpdateInput,
  ): Promise<
    F68ServiceResult<{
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
        message: 'MCP contracting session not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F68PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F68_EVENT_TYPE,
      source: '/api/v2/documenso/mcp-agentic-contracting',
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

    const nextPayload: F68PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the MCP contracting session and retry'
            : 'MCP contracting session not found',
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

  const deleteMcpSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F68ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'MCP contracting session not found or already deleted',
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

  const formatSseForMcpSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F68ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getMcpSession(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F68PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F68_EVENT_TYPE,
        source: '/api/v2/documenso/mcp-agentic-contracting',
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
    createMcpSession,
    getMcpSession,
    listMcpSessions,
    updateMcpSession,
    deleteMcpSession,
    formatSseForMcpSession,
  };
};
