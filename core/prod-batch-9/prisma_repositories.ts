import { randomUUID } from 'node:crypto';

import type {
  FeatureStateRepository,
  FeatureStateRow,
  PrismaModelDelegate,
  PrismaUsageLedgerDelegate,
  UsageLedgerRow,
} from '../prod-batch-1/prisma_repositories';

export type Batch9PrismaClientLike = {
  documensoAcroformRendersF41: PrismaModelDelegate;
  documensoPadesLtvSealsF42: PrismaModelDelegate;
  documensoCscQesSessionsF43: PrismaModelDelegate;
  documensoAadhaarDscHubF44: PrismaModelDelegate;
  documensoByoHsmZeroExfilF45: PrismaModelDelegate;
  documensoProdUsageLedger: PrismaUsageLedgerDelegate;
};

export type Batch9ModelKey =
  | 'documensoAcroformRendersF41'
  | 'documensoPadesLtvSealsF42'
  | 'documensoCscQesSessionsF43'
  | 'documensoAadhaarDscHubF44'
  | 'documensoByoHsmZeroExfilF45';

const createBatch9ModelRepository = (
  prismaClient: Batch9PrismaClientLike,
  modelKey: Batch9ModelKey,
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

export const createBatch9PrismaRepositories = (prismaClient: Batch9PrismaClientLike) => {
  return {
    f41: createBatch9ModelRepository(prismaClient, 'documensoAcroformRendersF41', 'R33-F41'),
    f42: createBatch9ModelRepository(prismaClient, 'documensoPadesLtvSealsF42', 'R33-F42'),
    f43: createBatch9ModelRepository(prismaClient, 'documensoCscQesSessionsF43', 'R33-F43'),
    f44: createBatch9ModelRepository(prismaClient, 'documensoAadhaarDscHubF44', 'R33-F44'),
    f45: createBatch9ModelRepository(prismaClient, 'documensoByoHsmZeroExfilF45', 'R33-F45'),
  };
};
