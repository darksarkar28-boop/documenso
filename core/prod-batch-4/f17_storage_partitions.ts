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
import type { ArchiveReceipt, VerifyArchive } from './f17_archive';

export const F17_FEATURE_CODE = 'R33-F17';
export const F17_EVENT_TYPE = 'com.signet.r33.postgres_object_store_partitioning_backup.v1';

export const f17CreateSchema = z.object({
  tableName: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/),
  shardCount: z.number().int().min(2).max(256).default(16),
  timeBucketIsoMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  objectStoreBucket: z.string().regex(/^(?![0-9.]+$)(?!.*\.\.)[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/),
  backupRetentionDays: z.number().int().min(7).max(3650).default(365),
  estimatedRows: z.number().int().min(0).default(0),
  rpoMinutes: z.number().int().min(1).max(1440).default(15),
});

export const f17UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['PROVISIONED', 'ACTIVE', 'BACKING_UP', 'ARCHIVED', 'DEGRADED']),
  backupChecksumHex: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  note: z.string().max(512).optional(),
});

export type F17CreateInput = z.infer<typeof f17CreateSchema>;
export type F17UpdateInput = z.infer<typeof f17UpdateSchema>;

export type F17PartitionPlacement = {
  shardIndex: number;
  partitionName: string;
  objectStorePrefix: string;
};

export type F17PayloadState = {
  tableName: string;
  shardCount: number;
  timeBucketIsoMonth: string;
  objectStoreBucket: string;
  backupRetentionDays: number;
  estimatedRows: number;
  rpoMinutes: number;
  shardIndex: number;
  partitionName: string;
  objectStorePrefix: string;
  backupManifestSignatureHex: string;
  backupChecksumHex?: string;
  archiveReceipt?: ArchiveReceipt;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F17ServiceResult<TData> =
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

export const computeTenantShardPartition = (
  tenantId: string,
  shardCount: number,
  timeBucketIsoMonth: string,
): F17PartitionPlacement => {
  if (
    !/^[a-zA-Z0-9_-]{1,128}$/.test(tenantId) ||
    !Number.isInteger(shardCount) ||
    shardCount < 2 ||
    shardCount > 256 ||
    !/^\d{4}-(0[1-9]|1[0-2])$/.test(timeBucketIsoMonth)
  ) {
    throw new RangeError('Invalid partition coordinates');
  }
  const digestHex = createHash('sha256').update(`${tenantId}:${timeBucketIsoMonth}`).digest('hex');
  const hashInt = Number.parseInt(digestHex.slice(0, 8), 16);
  const shardIndex = hashInt % shardCount;
  const paddedShard = String(shardIndex).padStart(3, '0');
  const bucketSlug = timeBucketIsoMonth.replace('-', '_');

  return {
    shardIndex,
    partitionName: `p_${bucketSlug}_s${paddedShard}`,
    objectStorePrefix: `tenants/${tenantId}/buckets/${timeBucketIsoMonth}/shard-${paddedShard}/`,
  };
};

export const createF17StoragePartitionsService = (deps: {
  repository: FeatureStateRepository;
  verifyArchive?: VerifyArchive;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createPartition = async (
    principal: ProdPrincipal,
    rawInput: F17CreateInput,
    idempotencyKey: string,
  ): Promise<
    F17ServiceResult<{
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
        message: 'Storage partition circuit breaker is open; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for storage partition operations',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const placement = computeTenantShardPartition(principal.tenantId, rawInput.shardCount, rawInput.timeBucketIsoMonth);
    const initialStatus = 'PROVISIONED';
    const requestHash = computePayloadHash(rawInput);

    const backupManifestSignatureHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.tableName}:${placement.partitionName}:${rawInput.objectStoreBucket}:${placement.objectStorePrefix}:${rawInput.backupRetentionDays}:${rawInput.rpoMinutes}:${requestHash}`,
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
      type: F17_EVENT_TYPE,
      source: '/api/v2/documenso/storage-partitions',
      subject: placement.partitionName,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        tableName: rawInput.tableName,
        shardIndex: placement.shardIndex,
        partitionName: placement.partitionName,
        objectStoreBucket: rawInput.objectStoreBucket,
        objectStorePrefix: placement.objectStorePrefix,
        timeBucketIsoMonth: rawInput.timeBucketIsoMonth,
        backupRetentionDays: rawInput.backupRetentionDays,
        rpoMinutes: rawInput.rpoMinutes,
        status: initialStatus,
        backupManifestSignatureHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F17PayloadState = {
      tableName: rawInput.tableName,
      shardCount: rawInput.shardCount,
      timeBucketIsoMonth: rawInput.timeBucketIsoMonth,
      objectStoreBucket: rawInput.objectStoreBucket,
      backupRetentionDays: rawInput.backupRetentionDays,
      estimatedRows: rawInput.estimatedRows,
      rpoMinutes: rawInput.rpoMinutes,
      shardIndex: placement.shardIndex,
      partitionName: placement.partitionName,
      objectStorePrefix: placement.objectStorePrefix,
      backupManifestSignatureHex,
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
          message: 'Idempotency-Key was already used with a different storage partition payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F17PayloadState>;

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

  const getPartition = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F17ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Storage partition not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F17PayloadState>;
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

  const listPartitions = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F17ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updatePartition = async (
    principal: ProdPrincipal,
    id: string,
    input: F17UpdateInput,
  ): Promise<
    F17ServiceResult<{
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
        message: 'Storage partition not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F17PayloadState;
    if (existing.version !== input.expectedVersion || existing.status === 'ARCHIVED') {
      return {
        ok: false,
        status: 409,
        code: 'VERSION_CONFLICT',
        message: 'Refresh the partition before changing its state.',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }
    const nextBackupChecksumHex = input.backupChecksumHex ?? prevPayload.backupChecksumHex;
    let archiveReceipt: ArchiveReceipt | null = null;
    if (input.status === 'ARCHIVED') {
      if (!nextBackupChecksumHex) {
        return {
          ok: false,
          status: 409,
          code: 'MISSING_BACKUP_CHECKSUM',
          message: 'A backup checksum is required before archiving.',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }
      const coordinates = f17CreateSchema.safeParse(prevPayload);
      if (!coordinates.success || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
        return {
          ok: false,
          status: 409,
          code: 'INVALID_PARTITION',
          message: 'Refresh the storage catalog entry.',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }
      const { tableName, timeBucketIsoMonth, shardCount, backupRetentionDays, objectStoreBucket } = coordinates.data;
      const { objectStorePrefix } = computeTenantShardPartition(principal.tenantId, shardCount, timeBucketIsoMonth);
      const objectKey = `${objectStorePrefix}${tableName}/${id}/${nextBackupChecksumHex}.dump`;
      if (!deps.verifyArchive) {
        return {
          ok: false,
          status: 503,
          code: 'ARCHIVE_VERIFIER_UNAVAILABLE',
          message: 'Configure backup verification before archiving.',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }
      try {
        archiveReceipt = await deps.verifyArchive({
          bucket: objectStoreBucket,
          objectKey,
          days: backupRetentionDays,
          checksum: nextBackupChecksumHex,
        });
      } catch {
        return {
          ok: false,
          status: 503,
          code: 'ARCHIVE_VERIFICATION_FAILED',
          message: 'The backup provider could not verify this object.',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }
      if (!archiveReceipt) {
        return {
          ok: false,
          status: 409,
          code: 'ARCHIVE_POLICY_FAILED',
          message: 'The backup does not satisfy the configured archive policy.',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }
    }
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(archiveReceipt ? { input, archiveReceipt } : input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;
    const backupManifestSignatureHex = hmacSha256Hex(
      `${principal.tenantId}:${prevPayload.tableName}:${prevPayload.partitionName}:${input.status}:${nextBackupChecksumHex ?? ''}:${nextAuditChecksum}`,
      deps.getSigningSecret(),
    );

    const event = createCloudEvent({
      type: F17_EVENT_TYPE,
      source: '/api/v2/documenso/storage-partitions',
      subject: existing.id,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        fromStatus: existing.status,
        toStatus: input.status,
        version: input.expectedVersion + 1,
        backupChecksumHex: nextBackupChecksumHex,
        backupManifestSignatureHex,
        auditChecksum: nextAuditChecksum,
      },
    });

    const nextPayload: F17PayloadState = {
      ...prevPayload,
      ...(archiveReceipt ? { archiveReceipt } : {}),
      backupChecksumHex: nextBackupChecksumHex,
      backupManifestSignatureHex,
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
            ? 'Optimistic lock version mismatch; refresh the partition and retry'
            : 'Storage partition not found',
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

  const deletePartition = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F17ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Storage partition not found or already deleted',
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

  const formatSseForPartition = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F17ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getPartition(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F17PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F17_EVENT_TYPE,
        source: '/api/v2/documenso/storage-partitions',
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
    createPartition,
    getPartition,
    listPartitions,
    updatePartition,
    deletePartition,
    formatSseForPartition,
  };
};
