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
  verifyHmacSha256Hex,
} from '../prod-batch-1/shared_primitives';
import type { ProdPrincipal } from '../prod-foundation/prod_auth_guard';

export const F12_FEATURE_CODE = 'R33-F12';
export const F12_EVENT_TYPE = 'com.signet.r33.typed_mcp_server_tool_schema_contract.v1';

export const f12ParameterSpecSchema = z.object({
  name: z.string().min(1).max(64),
  type: z.enum(['string', 'number', 'boolean']),
  required: z.boolean().default(true),
});

export const f12CreateSchema = z.object({
  toolName: z.string().min(1).max(128),
  toolVersion: z.string().min(1).max(32).default('1.0.0'),
  riskLevel: z.enum(['READ_ONLY', 'MUTATION', 'DESTRUCTIVE']),
  capabilityScope: z.string().min(1).max(128),
  capabilityTokenHex: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  parameterSchema: z.array(f12ParameterSpecSchema).max(32).default([]),
  arguments: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
  requiresHumanApproval: z.boolean().default(false),
});

export const f12UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['AWAITING_APPROVAL', 'APPROVED', 'EXECUTED', 'REJECTED', 'REVOKED']),
  approverNote: z.string().max(512).optional(),
});

export type F12CreateInput = z.infer<typeof f12CreateSchema>;
export type F12UpdateInput = z.infer<typeof f12UpdateSchema>;

export type F12PayloadState = {
  toolName: string;
  toolVersion: string;
  riskLevel: F12CreateInput['riskLevel'];
  capabilityScope: string;
  capabilityVerified: boolean;
  requiresHumanApproval: boolean;
  validatedArgKeys: string[];
  invocationProofHex: string;
  approverNote?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F12ServiceResult<TData> =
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

export const buildMcpCapabilityMessage = (tenantId: string, toolName: string, capabilityScope: string): string => {
  return `${tenantId}:${toolName}:${capabilityScope}`;
};

export const validateMcpToolArguments = (
  schema: readonly z.infer<typeof f12ParameterSpecSchema>[],
  args: Readonly<Record<string, string | number | boolean>>,
): { ok: true; validatedKeys: string[] } | { ok: false; errors: string[] } => {
  const errors: string[] = [];
  const allowed = new Map(schema.map((item) => [item.name, item]));

  for (const spec of schema) {
    const val = args[spec.name];
    if (val === undefined) {
      if (spec.required) {
        errors.push(`Missing required argument: ${spec.name}`);
      }
      continue;
    }

    if (typeof val !== spec.type) {
      errors.push(`Argument ${spec.name} expected ${spec.type}, received ${typeof val}`);
    }
  }

  for (const key of Object.keys(args)) {
    if (schema.length > 0 && !allowed.has(key)) {
      errors.push(`Unexpected argument not declared in tool schema: ${key}`);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return { ok: true, validatedKeys: Object.keys(args).sort() };
};

export const createF12McpGatewayService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createInvocation = async (
    principal: ProdPrincipal,
    rawInput: F12CreateInput,
    idempotencyKey: string,
  ): Promise<
    F12ServiceResult<{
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
        message: 'MCP gateway circuit breaker is open; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for MCP tool invocations',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const argCheck = validateMcpToolArguments(rawInput.parameterSchema, rawInput.arguments);
    if (!argCheck.ok) {
      return {
        ok: false,
        status: 422,
        code: 'TOOL_SCHEMA_VALIDATION_FAILED',
        message: argCheck.errors.join('; '),
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    let capabilityVerified = false;
    if (rawInput.capabilityTokenHex) {
      const msg = buildMcpCapabilityMessage(principal.tenantId, rawInput.toolName, rawInput.capabilityScope);
      capabilityVerified = verifyHmacSha256Hex(msg, deps.getSigningSecret(), rawInput.capabilityTokenHex);
      if (!capabilityVerified) {
        return {
          ok: false,
          status: 403,
          code: 'INVALID_CAPABILITY_TOKEN',
          message: 'MCP capability token signature verification failed',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }
    }

    const needsApproval = rawInput.requiresHumanApproval || rawInput.riskLevel === 'DESTRUCTIVE';
    const initialStatus = needsApproval ? 'AWAITING_APPROVAL' : 'EXECUTED';

    const requestHash = computePayloadHash(rawInput);
    const invocationProofHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.toolName}:${rawInput.toolVersion}:${requestHash}`,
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
      type: F12_EVENT_TYPE,
      source: '/api/v2/documenso/mcp-gateway',
      subject: rawInput.toolName,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        toolName: rawInput.toolName,
        riskLevel: rawInput.riskLevel,
        status: initialStatus,
        capabilityVerified,
        invocationProofHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F12PayloadState = {
      toolName: rawInput.toolName,
      toolVersion: rawInput.toolVersion,
      riskLevel: rawInput.riskLevel,
      capabilityScope: rawInput.capabilityScope,
      capabilityVerified,
      requiresHumanApproval: needsApproval,
      validatedArgKeys: argCheck.validatedKeys,
      invocationProofHex,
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
          message: 'Idempotency-Key was already used with a different MCP tool invocation payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F12PayloadState>;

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

  const getInvocation = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F12ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'MCP tool invocation not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F12PayloadState>;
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

  const listInvocations = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F12ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateInvocation = async (
    principal: ProdPrincipal,
    id: string,
    input: F12UpdateInput,
  ): Promise<
    F12ServiceResult<{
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
        message: 'MCP tool invocation not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F12PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F12_EVENT_TYPE,
      source: '/api/v2/documenso/mcp-gateway',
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

    const nextPayload: F12PayloadState = {
      ...prevPayload,
      approverNote: input.approverNote ?? prevPayload.approverNote,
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
            ? 'Optimistic lock version mismatch; refresh the invocation and retry'
            : 'MCP tool invocation not found',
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

  const deleteInvocation = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F12ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'MCP tool invocation not found or already deleted',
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

  const formatSseForInvocation = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F12ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getInvocation(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F12PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F12_EVENT_TYPE,
        source: '/api/v2/documenso/mcp-gateway',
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
    createInvocation,
    getInvocation,
    listInvocations,
    updateInvocation,
    deleteInvocation,
    formatSseForInvocation,
  };
};
