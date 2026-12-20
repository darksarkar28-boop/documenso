import { randomUUID } from 'node:crypto';

import type {
  FeatureStateRepository,
  FeatureStateRow,
  PrismaModelDelegate,
  PrismaUsageLedgerDelegate,
  UsageLedgerRow,
} from '../prod-batch-1/prisma_repositories';

export type Batch11PrismaClientLike = {
  documensoCrmDealSyncF51: PrismaModelDelegate;
  documensoVdrNdaGatesF52: PrismaModelDelegate;
  documensoPart11GxpPacksF53: PrismaModelDelegate;
  documensoPaymentGatedSealsF54: PrismaModelDelegate;
  documensoHybridRoutingDagsF55: PrismaModelDelegate;
  documensoProdUsageLedger: PrismaUsageLedgerDelegate;
};

export type Batch11ModelKey =
  | 'documensoCrmDealSyncF51'
  | 'documensoVdrNdaGatesF52'
  | 'documensoPart11GxpPacksF53'
  | 'documensoPaymentGatedSealsF54'
  | 'documensoHybridRoutingDagsF55';

const createBatch11ModelRepository = (
  prismaClient: Batch11PrismaClientLike,
  modelKey: Batch11ModelKey,
  featureCode: string,
): FeatureStateRepository => {
  const delegate = prismaClient[modelKey];
  const ledger = prismaClient.documensoProdUsageLedger;

  const findByIdForTenant = async (tenantId: string, id: string): Promise<FeatureStateRow | null> => {
    return await delegate.findFirst({
      where: {
        id,
        tenant_id: tenantId,
        deleted_at: null,
      },
    });
  };

  const listByTenant = async (tenantId: string, limit = 50): Promise<FeatureStateRow[]> => {
    return await delegate.findMany({
      where: {
        tenant_id: tenantId,
        deleted_at: null,
      },
      orderBy: {
        created_at: 'desc',
      },
      take: Math.min(Math.max(1, limit), 100),
    });
  };

  const createIdempotentWithLedger: FeatureStateRepository['createIdempotentWithLedger'] = async (input) => {
    const existing = await delegate.findFirst({
      where: {
        tenant_id: input.tenantId,
        idempotency_key: input.idempotencyKey,
      },
    });

    if (existing) {
      if (existing.request_hash !== input.requestHash) {
        return {
          outcome: 'CONFLICT',
          existingRecord: existing,
        };
      }

      return {
        outcome: 'REPLAYED',
        record: existing,
      };
    }

    const id = `${featureCode.toLowerCase()}_${randomUUID()}`;
    const created = await delegate.create({
      data: {
        id,
        tenant_id: input.tenantId,
        idempotency_key: input.idempotencyKey,
        status: input.status,
        version: 1,
        request_hash: input.requestHash,
        payload_json: input.payloadJson,
        audit_checksum: input.auditChecksum,
        deleted_at: null,
      },
    });

    await ledger.create({
      data: {
        id: `ldg_${randomUUID()}`,
        tenant_id: input.tenantId,
        feature_code: featureCode,
        resource_id: created.id,
        actor_id: input.actorId,
        units_consumed: input.unitsConsumed ?? 1,
        idempotency_key: input.idempotencyKey,
      },
    });

    return {
      outcome: 'CREATED',
      record: created,
    };
  };

  const updateWithOptimisticLock: FeatureStateRepository['updateWithOptimisticLock'] = async (input) => {
    const existing = await delegate.findFirst({
      where: {
        id: input.id,
        tenant_id: input.tenantId,
        deleted_at: null,
      },
    });

    if (!existing) {
      return {
        ok: false,
        reason: 'NOT_FOUND',
      };
    }

    const updated = await delegate.updateMany({
      where: {
        id: input.id,
        tenant_id: input.tenantId,
        version: input.expectedVersion,
        deleted_at: null,
      },
      data: {
        status: input.status,
        version: input.expectedVersion + 1,
        payload_json: input.payloadJson,
        audit_checksum: input.auditChecksum,
      },
    });

    if (updated.count === 0) {
      return {
        ok: false,
        reason: 'VERSION_CONFLICT',
      };
    }

    const refreshed = await delegate.findFirst({
      where: {
        id: input.id,
        tenant_id: input.tenantId,
        deleted_at: null,
      },
    });

    if (!refreshed) {
      return {
        ok: false,
        reason: 'NOT_FOUND',
      };
    }

    return {
      ok: true,
      record: refreshed,
    };
  };

  const softDeletePreservingLedger: FeatureStateRepository['softDeletePreservingLedger'] = async (input) => {
    const res = await delegate.updateMany({
      where: {
        id: input.id,
        tenant_id: input.tenantId,
        deleted_at: null,
      },
      data: {
        status: 'DELETED',
        deleted_at: new Date(),
      },
    });

    return {
      deleted: res.count > 0,
    };
  };

  const listUsageLedger = async (tenantId: string, limit = 50): Promise<UsageLedgerRow[]> => {
    return await ledger.findMany({
      where: {
        tenant_id: tenantId,
        feature_code: featureCode,
      },
      orderBy: {
        created_at: 'desc',
      },
      take: Math.min(Math.max(1, limit), 100),
    });
  };

  return {
    findByIdForTenant,
    listByTenant,
    createIdempotentWithLedger,
    updateWithOptimisticLock,
    softDeletePreservingLedger,
    listUsageLedger,
  };
};

export const createBatch11PrismaRepositories = (prismaClient: Batch11PrismaClientLike) => {
  return {
    f51: createBatch11ModelRepository(prismaClient, 'documensoCrmDealSyncF51', 'R33-F51'),
    f52: createBatch11ModelRepository(prismaClient, 'documensoVdrNdaGatesF52', 'R33-F52'),
    f53: createBatch11ModelRepository(prismaClient, 'documensoPart11GxpPacksF53', 'R33-F53'),
    f54: createBatch11ModelRepository(prismaClient, 'documensoPaymentGatedSealsF54', 'R33-F54'),
    f55: createBatch11ModelRepository(prismaClient, 'documensoHybridRoutingDagsF55', 'R33-F55'),
  };
};
