import { createPublicKey, verify } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';

import type { ProdPrincipal } from '../prod-foundation/prod_auth_guard';
import type { FeatureStateRepository, FeatureStateRow } from './prisma_repositories';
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
  validateBoundedDag,
  verifyAuditChain,
} from './shared_primitives';

export const F01_FEATURE_CODE = 'R33-F01';
export const F01_EVENT_TYPE = 'com.signet.r33.multi_provider_eidas_qes_aadhaar_esign.v1';

export const f01StepSchema = z.object({
  id: z.string().min(1).max(64),
  provider: z.enum(['eidas_qes_csc', 'aadhaar_esign_esp', 'swisscom_ais', 'idnow_qes']),
  jurisdiction: z.enum(['EU', 'IN', 'CH', 'UK']),
  dependsOn: z.array(z.string().min(1).max(64)).max(16).default([]),
});

export const f01CreateSchema = z.object({
  documentId: z.string().min(1).max(128),
  signerEmail: z.string().email(),
  assuranceLevel: z.enum(['QES', 'AES', 'AADHAAR_OTP', 'AADHAAR_BIOMETRIC']),
  providerProfile: z.enum(['eidas_qes_csc', 'aadhaar_esign_esp', 'hybrid_eu_in']),
  documentSha256: z.string().regex(/^[a-f0-9]{64}$/i, 'documentSha256 must be a 64-char hex SHA-256 digest'),
  workflowSteps: z.array(f01StepSchema).min(1).max(32),
  metadata: z.record(z.string().max(256)).optional(),
});

export const f01UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  proofs: z
    .array(
      z.object({ stepId: z.string().min(1).max(64), signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/) }).strict(),
    )
    .max(32)
    .optional(),
  status: z.enum(['CHALLENGE_REQUESTED', 'SIGNED', 'FAILED', 'CANCELLED']),
  providerTransactionId: z.string().min(1).max(128).optional(),
  checkpointNote: z.string().max(512).optional(),
});

export type F01CreateInput = z.infer<typeof f01CreateSchema>;
export type F01UpdateInput = z.infer<typeof f01UpdateSchema>;

export type F01PayloadState = {
  documentId: string;
  signerEmail: string;
  assuranceLevel: F01CreateInput['assuranceLevel'];
  providerProfile: F01CreateInput['providerProfile'];
  documentSha256: string;
  compiledOrder: string[];
  dagDepth: number;
  dagEdgeCount: number;
  workflowSteps: F01CreateInput['workflowSteps'];
  checkpointProof: string;
  proofs?: F01UpdateInput['proofs'];
  providerTransactionId?: string;
  checkpointNote?: string;
  metadata?: Record<string, string>;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F01ServiceResult<TData> =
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

export const compileQesWorkflowDag = (
  steps: readonly F01CreateInput['workflowSteps'][number][],
):
  | {
      ok: true;
      orderedIds: string[];
      depth: number;
      edgeCount: number;
    }
  | {
      ok: false;
      code: string;
      message: string;
    } => {
  return validateBoundedDag(
    steps.map((step) => ({
      id: step.id,
      dependsOn: step.dependsOn,
    })),
    {
      maxNodes: 32,
      maxDepth: 8,
      maxEdges: 64,
    },
  );
};

export const createF01QesAadhaarService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  trust?: Record<string, string | undefined>;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createSession = async (
    principal: ProdPrincipal,
    rawInput: F01CreateInput,
    idempotencyKey: string,
  ): Promise<
    F01ServiceResult<{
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
        message: 'Tenant QES/Aadhaar pipeline is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for QES/Aadhaar session creation',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const dagResult = compileQesWorkflowDag(rawInput.workflowSteps);
    if (!dagResult.ok) {
      return {
        ok: false,
        status: 400,
        code: dagResult.code,
        message: dagResult.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const requestHash = computePayloadHash(rawInput);
    const signingSecret = deps.getSigningSecret();
    const checkpointProof = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.documentId}:${rawInput.documentSha256}:${dagResult.orderedIds.join(',')}`,
      signingSecret,
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'COMPILED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });

    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';
    const event = createCloudEvent({
      type: F01_EVENT_TYPE,
      source: '/api/v2/documenso/qes-aadhaar',
      subject: rawInput.documentId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        providerProfile: rawInput.providerProfile,
        assuranceLevel: rawInput.assuranceLevel,
        compiledOrder: dagResult.orderedIds,
        checkpointProof,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F01PayloadState = {
      documentId: rawInput.documentId,
      signerEmail: rawInput.signerEmail,
      assuranceLevel: rawInput.assuranceLevel,
      providerProfile: rawInput.providerProfile,
      documentSha256: rawInput.documentSha256.toLowerCase(),
      compiledOrder: dagResult.orderedIds,
      dagDepth: dagResult.depth,
      dagEdgeCount: dagResult.edgeCount,
      workflowSteps: rawInput.workflowSteps,
      checkpointProof,
      metadata: rawInput.metadata,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'COMPILED',
        payloadJson: payloadState as unknown as Record<string, unknown>,
        auditChecksum: latestAuditChecksum,
        unitsConsumed: rawInput.workflowSteps.length,
      });

      resilience.recordTenantSuccess(principal.tenantId);

      if (persisted.outcome === 'CONFLICT') {
        return {
          ok: false,
          status: 409,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'Idempotency-Key was already used with a different request payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F01PayloadState>;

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

  const getSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F01ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'QES/Aadhaar session not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F01PayloadState>;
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

  const listSessions = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F01ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateSession = async (
    principal: ProdPrincipal,
    id: string,
    input: F01UpdateInput,
  ): Promise<
    F01ServiceResult<{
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
        message: 'QES/Aadhaar session not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F01PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    if (
      existing.version !== input.expectedVersion ||
      !verifyAuditChain(prevChain).valid ||
      prevChain.at(-1)?.auditChecksum !== existing.audit_checksum
    ) {
      return {
        ok: false,
        status: 409,
        code: 'VERSION_CONFLICT',
        message: 'Refresh the signing session',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }
    const completing = input.status === 'SIGNED';
    const pending = existing.status === 'CHALLENGE_REQUESTED';
    if (
      (existing.status !== 'COMPILED' && !pending) ||
      (input.status === 'CHALLENGE_REQUESTED' && pending) ||
      (completing && (!pending || !input.providerTransactionId || !input.proofs)) ||
      (!completing && (input.providerTransactionId || input.proofs))
    ) {
      return {
        ok: false,
        status: 409,
        code: 'INVALID_TRANSITION',
        message: 'Request a challenge before supplying signed provider evidence',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }
    if (completing) {
      const verdict = verifyProviderSteps(
        deps.trust?.DOCUMENSO_QES_TRUST,
        principal.tenantId,
        id,
        existing.version,
        prevPayload,
        input,
      );
      if (verdict !== 'accepted') {
        return {
          ok: false,
          status: verdict === 'unavailable' ? 503 : 400,
          code: verdict === 'unavailable' ? 'OWN03_PROVIDER_UNAVAILABLE' : 'INVALID_PROVIDER_PROOF',
          message: 'Provider evidence could not be verified',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }
    }
    const updateHash = computePayloadHash(input);
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: updateHash,
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F01_EVENT_TYPE,
      source: '/api/v2/documenso/qes-aadhaar',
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

    const nextPayload: F01PayloadState = {
      ...prevPayload,
      proofs: input.proofs,
      providerTransactionId: input.providerTransactionId ?? prevPayload.providerTransactionId,
      checkpointNote: input.checkpointNote ?? prevPayload.checkpointNote,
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
            ? 'Optimistic lock version mismatch; refresh the session and retry'
            : 'QES/Aadhaar session not found',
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

  const deleteSession = async (
    principal: ProdPrincipal,
    id: string,
    expectedVersion: number,
  ): Promise<F01ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
    const startMark = performance.now();
    const res = await deps.repository.softDeletePreservingLedger({
      actorId: principal.actorId,
      expectedVersion,
      tenantId: principal.tenantId,
      id,
    });

    if (!res.deleted) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'QES/Aadhaar session not found or already deleted',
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

  const formatSseForSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F01ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getSession(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F01PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F01_EVENT_TYPE,
        source: '/api/v2/documenso/qes-aadhaar',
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
    createSession,
    getSession,
    listSessions,
    updateSession,
    deleteSession,
    formatSseForSession,
  };
};

export const signingChallenge = (
  tenant: string,
  id: string,
  version: number,
  state: F01PayloadState,
  transaction: string,
  stepId: string,
) =>
  Buffer.from(
    JSON.stringify([
      'contracts.esign.envelope.v1',
      tenant,
      id,
      version,
      state.documentId,
      state.documentSha256,
      state.signerEmail,
      state.assuranceLevel,
      state.checkpointProof,
      state.auditChain.at(-1)?.auditChecksum,
      transaction,
      stepId,
    ]),
  );

export const verifyProviderSteps = (
  trust: string | undefined,
  tenant: string,
  id: string,
  version: number,
  state: F01PayloadState,
  input: F01UpdateInput,
) => {
  if (
    !input.providerTransactionId ||
    !input.proofs ||
    !state.workflowSteps.length ||
    input.proofs.length !== state.workflowSteps.length
  ) {
    return 'invalid';
  }
  try {
    const keys = z.record(z.record(z.string())).parse(JSON.parse(trust ?? '{}'));
    for (const step of state.workflowSteps) {
      const proof = input.proofs.find((item) => item.stepId === step.id);
      const pem = keys[tenant]?.[step.provider];
      if (!pem) {
        return 'unavailable';
      }
      const key = createPublicKey(pem);
      if (
        !proof ||
        key.asymmetricKeyType !== 'ed25519' ||
        !verify(
          null,
          signingChallenge(tenant, id, version, state, input.providerTransactionId, step.id),
          key,
          Buffer.from(proof.signature, 'base64'),
        )
      ) {
        return 'invalid';
      }
    }
    return 'accepted';
  } catch {
    return 'unavailable';
  }
};
