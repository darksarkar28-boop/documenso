import { randomUUID } from 'node:crypto';

export type FeatureStateRow = {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  status: string;
  version: number;
  request_hash: string;
  payload_json: unknown;
  audit_checksum: string;
  deleted_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

export type UsageLedgerRow = {
  id: string;
  tenant_id: string;
  feature_code: string;
  resource_id: string;
  actor_id: string;
  units_consumed: number;
  idempotency_key: string;
  created_at: Date;
};

export type PrismaModelDelegate = {
  create: (args: { data: Record<string, unknown> }) => Promise<FeatureStateRow>;
  findFirst: (args: { where: Record<string, unknown> }) => Promise<FeatureStateRow | null>;
  findMany: (args: {
    where: Record<string, unknown>;
    orderBy?: Record<string, 'asc' | 'desc'>;
    take?: number;
  }) => Promise<FeatureStateRow[]>;
  updateMany: (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => Promise<{ count: number }>;
};

export type PrismaUsageLedgerDelegate = {
  create: (args: { data: Record<string, unknown> }) => Promise<UsageLedgerRow>;
  findMany: (args: {
    where: Record<string, unknown>;
    orderBy?: Record<string, 'asc' | 'desc'>;
    take?: number;
  }) => Promise<UsageLedgerRow[]>;
};

export type Batch1PrismaClientLike = {
  documensoCoreF01StateF01: PrismaModelDelegate;
  documensoCoreF02StateF02: PrismaModelDelegate;
  documensoCoreF03StateF03: PrismaModelDelegate;
  documensoCoreF04StateF04: PrismaModelDelegate;
  documensoCoreF05StateF05: PrismaModelDelegate;
  documensoProdUsageLedger: PrismaUsageLedgerDelegate;
};

export type FeatureModelKey =
  | 'documensoCoreF01StateF01'
  | 'documensoCoreF02StateF02'
  | 'documensoCoreF03StateF03'
  | 'documensoCoreF04StateF04'
  | 'documensoCoreF05StateF05';

export type CreateIdempotentOutcome =
  | {
      outcome: 'CREATED';
      record: FeatureStateRow;
    }
  | {
      outcome: 'REPLAYED';
      record: FeatureStateRow;
    }
  | {
      outcome: 'CONFLICT';
      existingRecord: FeatureStateRow;
    };

export type OptimisticUpdateOutcome =
  | {
      ok: true;
      record: FeatureStateRow;
    }
  | {
      ok: false;
      reason: 'NOT_FOUND' | 'VERSION_CONFLICT';
    };

export const createFeatureStateRepository = (
  prismaClient: Batch1PrismaClientLike,
  modelKey: FeatureModelKey,
  featureCode: string,
) => {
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

  const createIdempotentWithLedger = async (input: {
    tenantId: string;
    actorId: string;
    idempotencyKey: string;
    requestHash: string;
    status: string;
    payloadJson: Record<string, unknown>;
    auditChecksum: string;
    unitsConsumed?: number;
  }): Promise<CreateIdempotentOutcome> => {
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

  const updateWithOptimisticLock = async (input: {
    tenantId: string;
    id: string;
    expectedVersion: number;
    status: string;
    payloadJson: Record<string, unknown>;
    auditChecksum: string;
  }): Promise<OptimisticUpdateOutcome> => {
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

  const softDeletePreservingLedger = async (input: { tenantId: string; id: string }): Promise<{ deleted: boolean }> => {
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

export type FeatureStateRepository = ReturnType<typeof createFeatureStateRepository>;

export const createBatch1PrismaRepositories = (prismaClient: Batch1PrismaClientLike) => {
  return {
    f01: createFeatureStateRepository(prismaClient, 'documensoCoreF01StateF01', 'R33-F01'),
    f02: createFeatureStateRepository(prismaClient, 'documensoCoreF02StateF02', 'R33-F02'),
    f03: createFeatureStateRepository(prismaClient, 'documensoCoreF03StateF03', 'R33-F03'),
    f04: createFeatureStateRepository(prismaClient, 'documensoCoreF04StateF04', 'R33-F04'),
    f05: createFeatureStateRepository(prismaClient, 'documensoCoreF05StateF05', 'R33-F05'),
  };
};
