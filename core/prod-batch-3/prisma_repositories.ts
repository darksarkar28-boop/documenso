import {
  type AtomicFeatureInsert,
  createFeatureStateRepository,
  type PrismaModelDelegate,
  type PrismaUsageLedgerDelegate,
  type Transactional,
} from '../prod-batch-1/prisma_repositories';

export type Batch3PrismaClientLike = Transactional<{
  documensoTelemetrySloWindowsF11: PrismaModelDelegate;
  documensoMcpToolInvocationsF12: PrismaModelDelegate;
  documensoCloudeventsOutboxF13: PrismaModelDelegate;
  documensoSearchSyncCheckpointsF14: PrismaModelDelegate;
  documensoCiQualitySnapshotsF15: PrismaModelDelegate;
  documensoProdUsageLedger: PrismaUsageLedgerDelegate;
}>;

export type Batch3ModelKey =
  | 'documensoTelemetrySloWindowsF11'
  | 'documensoMcpToolInvocationsF12'
  | 'documensoCloudeventsOutboxF13'
  | 'documensoSearchSyncCheckpointsF14'
  | 'documensoCiQualitySnapshotsF15';

export const createBatch3PrismaRepositories = (
  prismaClient: Batch3PrismaClientLike,
  insertOutbox?: AtomicFeatureInsert,
) => {
  return {
    f11: createFeatureStateRepository(prismaClient, 'documensoTelemetrySloWindowsF11', 'R33-F11'),
    f12: createFeatureStateRepository(prismaClient, 'documensoMcpToolInvocationsF12', 'R33-F12'),
    f13: createFeatureStateRepository(prismaClient, 'documensoCloudeventsOutboxF13', 'R33-F13', insertOutbox),
    f14: createFeatureStateRepository(prismaClient, 'documensoSearchSyncCheckpointsF14', 'R33-F14'),
    f15: createFeatureStateRepository(prismaClient, 'documensoCiQualitySnapshotsF15', 'R33-F15'),
  };
};
