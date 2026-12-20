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

export const F39_FEATURE_CODE = 'R33-F39';
export const F39_EVENT_TYPE = 'com.signet.r33.standalone_desktop_app_documenso_smartcard_signe.v1';

const pendingOpSchema = z.object({
  opId: z.string().min(1).max(128),
  seq: z.number().int().min(1),
  kind: z.enum(['PKCS11_SIGN', 'PADES_SEAL', 'FOLDER_WATCH_DISPATCH']),
});

export const f39CreateSchema = z.object({
  deviceId: z.string().min(2).max(128),
  platformOs: z.enum(['WIN_11', 'MACOS_14', 'UBUNTU_24_04']),
  lastSeq: z.number().int().nonnegative(),
  pendingOps: z.array(pendingOpSchema).min(1).max(100),
  airGappedMode: z.boolean().default(false),
  coldLaunchMs: z.number().nonnegative().default(890),
  idleRamMb: z.number().nonnegative().default(142),
});

export const f39UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['SYNCED', 'OFFLINE_QUEUED', 'CONFLICT_DIFF', 'REVOKED']),
  note: z.string().max(512).optional(),
});

export type F39PendingOp = z.infer<typeof pendingOpSchema>;
export type F39CreateInput = z.infer<typeof f39CreateSchema>;
export type F39UpdateInput = z.infer<typeof f39UpdateSchema>;

export type F39ReconciliationResult = {
  acceptedOps: F39PendingOp[];
  nextSeq: number;
  droppedCount: number;
};

export type F39PayloadState = {
  deviceId: string;
  platformOs: F39CreateInput['platformOs'];
  lastSeq: number;
  nextSeq: number;
  acceptedOps: F39PendingOp[];
  droppedCount: number;
  airGappedMode: boolean;
  coldLaunchMs: number;
  idleRamMb: number;
  withinLaunchSla: boolean;
  withinRamSla: boolean;
  syncCursorSignatureHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F39ServiceResult<TData> =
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

export const reconcileDesktopDeltaOps = (
  lastSeq: number,
  pendingOps: readonly F39PendingOp[],
): F39ReconciliationResult => {
  const seenOpIds = new Set<string>();
  const acceptedOps: F39PendingOp[] = [];

  for (const op of pendingOps) {
    if (seenOpIds.has(op.opId)) {
      continue;
    }
    seenOpIds.add(op.opId);

    if (op.seq <= lastSeq) {
      continue;
    }

    acceptedOps.push({
      opId: op.opId,
      seq: op.seq,
      kind: op.kind,
    });
  }

  acceptedOps.sort((left, right) => left.seq - right.seq);

  const lastAccepted = acceptedOps[acceptedOps.length - 1];
  const nextSeq = lastAccepted ? lastAccepted.seq : lastSeq;
  const droppedCount = pendingOps.length - acceptedOps.length;

  return {
    acceptedOps,
    nextSeq,
    droppedCount,
  };
};

export const createF39DesktopAppService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createDesktopSyncState = async (
    principal: ProdPrincipal,
    rawInput: F39CreateInput,
    idempotencyKey: string,
  ): Promise<
    F39ServiceResult<{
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
        message: 'Desktop signer sync service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for desktop sync state creation',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const reconciled = reconcileDesktopDeltaOps(rawInput.lastSeq, rawInput.pendingOps);
    const withinLaunchSla = rawInput.coldLaunchMs < 1500;
    const withinRamSla = rawInput.idleRamMb < 180;
    const initialStatus = rawInput.airGappedMode ? 'OFFLINE_QUEUED' : 'SYNCED';

    const requestHash = computePayloadHash({
      deviceId: rawInput.deviceId,
      platformOs: rawInput.platformOs,
      lastSeq: rawInput.lastSeq,
      nextSeq: reconciled.nextSeq,
      acceptedOps: reconciled.acceptedOps,
      droppedCount: reconciled.droppedCount,
      airGappedMode: rawInput.airGappedMode,
    });

    const syncCursorSignatureHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.deviceId}:${reconciled.nextSeq}:${requestHash}`,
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
      type: F39_EVENT_TYPE,
      source: '/api/v2/documenso/desktop-app',
      subject: `${rawInput.deviceId}@seq:${reconciled.nextSeq}`,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        deviceId: rawInput.deviceId,
        platformOs: rawInput.platformOs,
        lastSeq: rawInput.lastSeq,
        nextSeq: reconciled.nextSeq,
        droppedCount: reconciled.droppedCount,
        airGappedMode: rawInput.airGappedMode,
        withinLaunchSla,
        withinRamSla,
        syncCursorSignatureHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F39PayloadState = {
      deviceId: rawInput.deviceId,
      platformOs: rawInput.platformOs,
      lastSeq: rawInput.lastSeq,
      nextSeq: reconciled.nextSeq,
      acceptedOps: reconciled.acceptedOps,
      droppedCount: reconciled.droppedCount,
      airGappedMode: rawInput.airGappedMode,
      coldLaunchMs: rawInput.coldLaunchMs,
      idleRamMb: rawInput.idleRamMb,
      withinLaunchSla,
      withinRamSla,
      syncCursorSignatureHex,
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
          message: 'Idempotency-Key was already used with a different desktop sync payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F39PayloadState>;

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

  const getDesktopSyncState = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F39ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Desktop sync state record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F39PayloadState>;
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

  const listDesktopSyncStates = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F39ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateDesktopSyncState = async (
    principal: ProdPrincipal,
    id: string,
    input: F39UpdateInput,
  ): Promise<
    F39ServiceResult<{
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
        message: 'Desktop sync state record not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F39PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F39_EVENT_TYPE,
      source: '/api/v2/documenso/desktop-app',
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

    const nextPayload: F39PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the desktop sync state record and retry'
            : 'Desktop sync state record not found',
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

  const deleteDesktopSyncState = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F39ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Desktop sync state record not found or already deleted',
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

  const formatSseForDesktopSyncState = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F39ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getDesktopSyncState(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F39PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F39_EVENT_TYPE,
        source: '/api/v2/documenso/desktop-app',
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
    createDesktopSyncState,
    getDesktopSyncState,
    listDesktopSyncStates,
    updateDesktopSyncState,
    deleteDesktopSyncState,
    formatSseForDesktopSyncState,
  };
};
