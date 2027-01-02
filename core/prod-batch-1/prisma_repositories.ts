import { randomUUID } from 'node:crypto';

import { getMutationContext } from '../prod-foundation/mutation-context';
import { type AuditTransition, appendAuditTransition, computePayloadHash, verifyAuditChain } from './shared_primitives';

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
  updateManyAndReturn?: (args: {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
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

export type Transactional<T> = T & {
  $transaction: <R>(work: (tx: T) => Promise<R>) => Promise<R>;
};

export type Batch1PrismaClientLike = Transactional<{
  documensoCoreF01StateF01: PrismaModelDelegate;
  documensoCoreF02StateF02: PrismaModelDelegate;
  documensoCoreF03StateF03: PrismaModelDelegate;
  documensoCoreF04StateF04: PrismaModelDelegate;
  documensoCoreF05StateF05: PrismaModelDelegate;
  documensoProdUsageLedger: PrismaUsageLedgerDelegate;
}>;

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
      reason: 'NOT_FOUND' | 'VERSION_CONFLICT' | 'TERMINAL_STATE' | 'INVALID_AUDIT_CHAIN';
    };

const terminalStates = new Set([
  'DELETED',
  'REVOKED',
  'CANCELLED',
  'CANCELED',
  'SHREDDED',
  'ARCHIVED',
  'SIGNED',
  'COMPLETED',
  'ABORTED',
  'WITHDRAWN',
  'EXPIRED',
]);

const auditChain = (payload: unknown): AuditTransition[] => {
  if (!payload || typeof payload !== 'object' || !('auditChain' in payload) || !Array.isArray(payload.auditChain)) {
    return [];
  }
  return payload.auditChain;
};

const validHead = (chain: AuditTransition[], checksum: string, status: string) => {
  const head = chain.at(-1);
  return head?.auditChecksum === checksum && head.toStatus === status && verifyAuditChain(chain).valid;
};

type StateModels<K extends string> = Record<K, PrismaModelDelegate> & {
  documensoProdUsageLedger: PrismaUsageLedgerDelegate;
};

type CreateStateInput = {
  tenantId: string;
  actorId: string;
  idempotencyKey: string;
  requestHash: string;
  status: string;
  payloadJson: Record<string, unknown>;
  auditChecksum: string;
  unitsConsumed?: number;
};

export type AtomicFeatureInsert = (input: CreateStateInput) => Promise<FeatureStateRow | null>;

const validateCreation = (input: CreateStateInput) => {
  const chain = auditChain(input.payloadJson);
  if (
    chain.length !== 1 ||
    !validHead(chain, input.auditChecksum, input.status) ||
    chain[0].actorId !== input.actorId
  ) {
    throw new Error('Invalid creation audit record');
  }
  if (input.unitsConsumed !== undefined && (!Number.isSafeInteger(input.unitsConsumed) || input.unitsConsumed < 0)) {
    throw new RangeError('Invalid usage units');
  }
};

export const createFeatureStateRepository = <K extends string>(
  prismaClient: Transactional<StateModels<K>>,
  modelKey: K,
  featureCode: string,
  insertOnce?: AtomicFeatureInsert,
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

  const createIdempotentWithLedger = async (input: CreateStateInput): Promise<CreateIdempotentOutcome> => {
    const auth = getMutationContext(input.tenantId);
    if (auth && auth.actorId !== input.actorId) {
      throw new Error('Mutation actor changed during request');
    }
    const where = { tenant_id: input.tenantId, idempotency_key: input.idempotencyKey };
    const resolveExisting = (row: FeatureStateRow): CreateIdempotentOutcome =>
      row.deleted_at || row.request_hash !== input.requestHash
        ? { outcome: 'CONFLICT', existingRecord: row }
        : { outcome: 'REPLAYED', record: row };
    if (insertOnce) {
      validateCreation(input);
      const record = await insertOnce(input);
      if (record) {
        return { outcome: 'CREATED', record };
      }
      // Read after the statement has finished. Its original MVCC snapshot
      // cannot see a competing transaction that just won this key.
      const winner = await delegate.findFirst({ where });
      if (!winner) {
        throw new Error('Missing idempotency winner');
      }
      return resolveExisting(winner);
    }
    try {
      return await prismaClient.$transaction(async (tx): Promise<CreateIdempotentOutcome> => {
        const existing = await tx[modelKey].findFirst({ where });
        if (existing) {
          return resolveExisting(existing);
        }
        validateCreation(input);
        const id = `${featureCode.toLowerCase()}_${randomUUID()}`;
        const created = await tx[modelKey].create({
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

        await tx.documensoProdUsageLedger.create({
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
      });
    } catch (error) {
      // A unique violation aborts the transaction. Read the winner on the primary after rollback.
      if (error && typeof error === 'object' && 'code' in error && error.code === 'P2002') {
        const winner = await prismaClient.$transaction((tx) => tx[modelKey].findFirst({ where }));
        if (winner) {
          return resolveExisting(winner);
        }
      }
      throw error;
    }
  };

  const updateWithOptimisticLock = (input: {
    tenantId: string;
    id: string;
    expectedVersion: number;
    observedPlacement?: FeatureStateRow;
    status: string;
    payloadJson: Record<string, unknown>;
    auditChecksum: string;
  }): Promise<OptimisticUpdateOutcome> => {
    const save = async (model: PrismaModelDelegate, observed?: FeatureStateRow): Promise<OptimisticUpdateOutcome> => {
      const where = { id: input.id, tenant_id: input.tenantId, deleted_at: null };
      const existing = observed ?? (await model.findFirst({ where }));
      if (!existing) {
        return { ok: false, reason: 'NOT_FOUND' };
      }
      if (existing.version !== input.expectedVersion) {
        return { ok: false, reason: 'VERSION_CONFLICT' };
      }
      // F07 creates an archive before timestamp verification or retention holds.
      const archiveMaintenance =
        featureCode === 'R33-F07' &&
        existing.status === 'ARCHIVED' &&
        ['LTV_VERIFIED', 'HOLD_ACTIVE', 'RETRY_SCHEDULED', 'FAILED'].includes(input.status);
      if ((terminalStates.has(existing.status) && !archiveMaintenance) || input.status === 'DELETED') {
        return { ok: false, reason: 'TERMINAL_STATE' };
      }
      const before = auditChain(existing.payload_json);
      const after = auditChain(input.payloadJson);
      const head = after.at(-1);
      const auth = getMutationContext(input.tenantId);
      if (
        !validHead(before, existing.audit_checksum, existing.status) ||
        after.length !== before.length + 1 ||
        !validHead(after, input.auditChecksum, input.status) ||
        head?.previousChecksum !== existing.audit_checksum ||
        (auth && auth.actorId !== head.actorId) ||
        head.fromStatus !== existing.status
      ) {
        return { ok: false, reason: 'INVALID_AUDIT_CHAIN' };
      }
      const data = {
        status: input.status,
        version: input.expectedVersion + 1,
        payload_json: input.payloadJson,
        audit_checksum: input.auditChecksum,
      };
      const match = {
        ...where,
        version: input.expectedVersion,
        audit_checksum: existing.audit_checksum,
      };
      if (observed && model.updateManyAndReturn) {
        // Reuse the authorized placement read only if the entire audited
        // snapshot still matches. PostgreSQL compares and returns it atomically.
        const [record] = await model.updateManyAndReturn({
          where: {
            ...match,
            status: observed.status,
            payload_json: {
              equals: observed.payload_json,
            },
          },
          data,
        });
        return record ? { ok: true, record } : { ok: false, reason: 'VERSION_CONFLICT' };
      }
      const { count } = await model.updateMany({ where: match, data });
      if (!count) {
        return { ok: false, reason: 'VERSION_CONFLICT' };
      }
      const record = await model.findFirst({ where });
      if (!record) {
        throw new Error('Updated state disappeared inside transaction');
      }
      return { ok: true, record };
    };
    const observed = input.observedPlacement;
    if (
      featureCode === 'R33-F03' &&
      observed &&
      observed.tenant_id === input.tenantId &&
      observed.id === input.id &&
      !observed.deleted_at &&
      delegate.updateManyAndReturn
    ) {
      return save(delegate, observed);
    }
    return prismaClient.$transaction((tx) => save(tx[modelKey]));
  };

  const softDeletePreservingLedger = async (input: {
    tenantId: string;
    id: string;
    expectedVersion?: number;
    actorId?: string;
  }) => {
    const context = getMutationContext(input.tenantId);
    const actorId = context?.actorId ?? input.actorId;
    const version = context?.expectedVersion ?? input.expectedVersion;
    if (!actorId || version === undefined || !Number.isSafeInteger(version) || version < 1) {
      throw new Error('Authenticated actor and expectedVersion required for deletion');
    }
    return await prismaClient.$transaction(async (tx) => {
      const model = tx[modelKey];
      const where = { id: input.id, tenant_id: input.tenantId, deleted_at: null };
      const existing = await model.findFirst({ where });
      if (!existing) {
        return { deleted: false, reason: 'NOT_FOUND' } as const;
      }
      const conflict = () => {
        if (context) {
          context.conflict = true;
        }
        return { deleted: false, reason: 'VERSION_CONFLICT' } as const;
      };
      if (existing.version !== version) {
        return conflict();
      }
      const before = auditChain(existing.payload_json);
      if (!validHead(before, existing.audit_checksum, existing.status)) {
        throw new Error('Invalid audit chain before deletion');
      }
      const chain = appendAuditTransition(before, {
        actorId,
        fromStatus: existing.status,
        toStatus: 'DELETED',
        payloadHash: computePayloadHash({ id: input.id, version }),
      });
      const { count } = await model.updateMany({
        where: { ...where, version, audit_checksum: existing.audit_checksum },
        data: {
          deleted_at: new Date(),
          status: 'DELETED',
          version: version + 1,
          payload_json: { ...(existing.payload_json as Record<string, unknown>), auditChain: chain },
          audit_checksum: chain[chain.length - 1].auditChecksum,
        },
      });
      return count ? ({ deleted: true } as const) : conflict();
    });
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
