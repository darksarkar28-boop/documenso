import { createPublicKey, verify } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';

import type { FeatureStateRepository, FeatureStateRow } from '../prod-batch-1/prisma_repositories';
import {
  type AuditTransition,
  appendAuditTransition,
  type CloudEventEnvelope,
  canonicalJson,
  computePayloadHash,
  createCloudEvent,
  createTenantResilienceController,
  formatCloudEventSse,
  hmacSha256Hex,
  measureServerLatencyMs,
  verifyAuditChain,
} from '../prod-batch-1/shared_primitives';
import type { ProdPrincipal } from '../prod-foundation/prod_auth_guard';

export const F15_FEATURE_CODE = 'R33-F15';
export const F15_EVENT_TYPE = 'com.signet.r33.automated_contract_load_regression_ci_suite.v1';

export const f15SchemaFieldSchema = z.object({
  path: z.string().min(1).max(128),
  method: z.enum(['GET', 'POST', 'PATCH', 'DELETE', 'PUT', 'OPTIONS', 'HEAD', 'TRACE']),
  responseHash: z.string().regex(/^[0-9a-f]{64}$/),
});

export const f15IdorProbeSchema = z.object({
  probeId: z.string().min(1).max(64),
  actorTenantId: z.string().min(1).max(128),
  targetTenantId: z.string().min(1).max(128),
  observedStatus: z.number().int().min(100).max(599),
});

const contracts = z
  .array(f15SchemaFieldSchema)
  .min(1)
  .max(256)
  .refine(
    (entries) => new Set(entries.map((entry) => `${entry.method} ${entry.path}`)).size === entries.length,
    'Each HTTP method and path must be unique.',
  );

export const f15CreateSchema = z.object({
  evidenceSignature: z
    .string()
    .regex(/^[A-Za-z0-9_-]{86}$/)
    .optional(),
  suiteName: z.string().min(1).max(128),
  commitSha: z.string().regex(/^[0-9a-f]{7,40}$/),
  baselineContracts: contracts,
  candidateContracts: contracts,
  idorProbes: z.array(f15IdorProbeSchema).max(128).default([]),
  p95LatencyMs: z.number().nonnegative(),
  slaCeilingMs: z.number().positive().default(120),
});

export const f15UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['DRIFT_DETECTED', 'IDOR_VIOLATION', 'SLA_BREACH', 'WAIVED']),
  note: z.string().max(512).optional(),
});

export type F15CreateInput = z.infer<typeof f15CreateSchema>;
export type F15UpdateInput = z.infer<typeof f15UpdateSchema>;

export type ContractDriftReport = {
  breakingRemovals: string[];
  hashChanges: string[];
  additions: string[];
  hasBreakingDrift: boolean;
};

export type F15PayloadState = {
  suiteName: string;
  commitSha: string;
  driftReport: ContractDriftReport;
  idorFailures: string[];
  slaBreached: boolean;
  p95LatencyMs: number;
  slaCeilingMs: number;
  provenanceVerified: boolean;
  snapshotAttestationHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F15ServiceResult<TData> =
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

export const detectOpenApiContractDrift = (
  baseline: readonly z.infer<typeof f15SchemaFieldSchema>[],
  candidate: readonly z.infer<typeof f15SchemaFieldSchema>[],
): ContractDriftReport => {
  const baseMap = new Map(baseline.map((item) => [`${item.method} ${item.path}`, item.responseHash]));
  const candMap = new Map(candidate.map((item) => [`${item.method} ${item.path}`, item.responseHash]));

  const breakingRemovals: string[] = [];
  const hashChanges: string[] = [];
  const additions: string[] = [];

  for (const [key, baseHash] of baseMap.entries()) {
    const candHash = candMap.get(key);
    if (!candHash) {
      breakingRemovals.push(key);
    } else if (candHash !== baseHash) {
      hashChanges.push(key);
    }
  }

  for (const key of candMap.keys()) {
    if (!baseMap.has(key)) {
      additions.push(key);
    }
  }

  return {
    breakingRemovals: breakingRemovals.sort(),
    hashChanges: hashChanges.sort(),
    additions: additions.sort(),
    hasBreakingDrift: breakingRemovals.length > 0 || hashChanges.length > 0,
  };
};

export const evaluateIdorProbes = (probes: readonly z.infer<typeof f15IdorProbeSchema>[]): string[] => {
  const failures: string[] = [];
  for (const probe of probes) {
    const isCrossTenant = probe.actorTenantId !== probe.targetTenantId;
    if (isCrossTenant && probe.observedStatus !== 403 && probe.observedStatus !== 404) {
      failures.push(`${probe.probeId}: cross-tenant access returned ${probe.observedStatus}`);
    }
  }
  return failures;
};

export const verifiedEvidence = (tenantId: string, report: F15CreateInput, publicKey?: string) => {
  const { evidenceSignature, ...data } = report;
  if (
    !publicKey ||
    !evidenceSignature ||
    data.commitSha.length !== 40 ||
    !data.idorProbes.some((probe) => probe.actorTenantId !== probe.targetTenantId)
  ) {
    return false;
  }
  try {
    const key = createPublicKey(publicKey);
    const signature = Buffer.from(evidenceSignature, 'base64url');
    return (
      key.asymmetricKeyType === 'ed25519' &&
      signature.toString('base64url') === evidenceSignature &&
      verify(null, Buffer.from(canonicalJson({ tenantId, report: data })), key, signature)
    );
  } catch {
    return false;
  }
};

export const createF15CiQualitySuiteService = (deps: {
  repository: FeatureStateRepository;
  verificationKey?: string;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createSnapshot = async (
    principal: ProdPrincipal,
    rawInput: F15CreateInput,
    idempotencyKey: string,
  ): Promise<
    F15ServiceResult<{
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
        message: 'CI quality suite is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for CI quality snapshots',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const driftReport = detectOpenApiContractDrift(rawInput.baselineContracts, rawInput.candidateContracts);
    const idorFailures = evaluateIdorProbes(rawInput.idorProbes);
    const slaBreached = rawInput.p95LatencyMs > rawInput.slaCeilingMs;

    const provenanceVerified = verifiedEvidence(principal.tenantId, rawInput, deps.verificationKey);
    const status =
      idorFailures.length > 0
        ? 'IDOR_VIOLATION'
        : driftReport.hasBreakingDrift
          ? 'DRIFT_DETECTED'
          : slaBreached
            ? 'SLA_BREACH'
            : provenanceVerified
              ? 'PASSED'
              : 'UNVERIFIED';

    const requestHash = computePayloadHash(rawInput);
    const snapshotAttestationHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.suiteName}:${rawInput.commitSha}:${status}:${requestHash}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: status,
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F15_EVENT_TYPE,
      source: '/api/v2/documenso/ci-quality-suite',
      subject: rawInput.commitSha,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        suiteName: rawInput.suiteName,
        status,
        hasBreakingDrift: driftReport.hasBreakingDrift,
        idorFailureCount: idorFailures.length,
        slaBreached,
        snapshotAttestationHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F15PayloadState = {
      provenanceVerified,
      suiteName: rawInput.suiteName,
      commitSha: rawInput.commitSha,
      driftReport,
      idorFailures,
      slaBreached,
      p95LatencyMs: rawInput.p95LatencyMs,
      slaCeilingMs: rawInput.slaCeilingMs,
      snapshotAttestationHex,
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
          message: 'Idempotency-Key was already used with a different CI snapshot payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F15PayloadState>;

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

  const getSnapshot = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F15ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'CI quality snapshot not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F15PayloadState>;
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

  const listSnapshots = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F15ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateSnapshot = async (
    principal: ProdPrincipal,
    id: string,
    input: F15UpdateInput,
  ): Promise<
    F15ServiceResult<{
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
        message: 'CI quality snapshot not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    if (input.status === 'WAIVED' && !input.note?.trim()) {
      return {
        ok: false,
        status: 400,
        code: 'WAIVER_REASON_REQUIRED',
        message: 'Record a reason for this waiver.',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }
    const prevPayload = existing.payload_json as F15PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F15_EVENT_TYPE,
      source: '/api/v2/documenso/ci-quality-suite',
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

    const nextPayload: F15PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the snapshot and retry'
            : 'CI quality snapshot not found',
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

  const deleteSnapshot = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F15ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'CI quality snapshot not found or already deleted',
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

  const formatSseForSnapshot = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F15ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getSnapshot(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F15PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F15_EVENT_TYPE,
        source: '/api/v2/documenso/ci-quality-suite',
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
    createSnapshot,
    getSnapshot,
    listSnapshots,
    updateSnapshot,
    deleteSnapshot,
    formatSseForSnapshot,
  };
};
