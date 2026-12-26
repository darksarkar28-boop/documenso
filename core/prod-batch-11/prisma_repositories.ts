import {
  createFeatureStateRepository,
  type PrismaModelDelegate,
  type PrismaUsageLedgerDelegate,
  type Transactional,
} from '../prod-batch-1/prisma_repositories';

export type Batch11PrismaClientLike = Transactional<{
  documensoCrmDealSyncF51: PrismaModelDelegate;
  documensoVdrNdaGatesF52: PrismaModelDelegate;
  documensoPart11GxpPacksF53: PrismaModelDelegate;
  documensoPaymentGatedSealsF54: PrismaModelDelegate;
  documensoHybridRoutingDagsF55: PrismaModelDelegate;
  documensoProdUsageLedger: PrismaUsageLedgerDelegate;
}>;

export type Batch11ModelKey =
  | 'documensoCrmDealSyncF51'
  | 'documensoVdrNdaGatesF52'
  | 'documensoPart11GxpPacksF53'
  | 'documensoPaymentGatedSealsF54'
  | 'documensoHybridRoutingDagsF55';

export const createBatch11PrismaRepositories = (prismaClient: Batch11PrismaClientLike) => {
  return {
    f51: createFeatureStateRepository(prismaClient, 'documensoCrmDealSyncF51', 'R33-F51'),
    f52: createFeatureStateRepository(prismaClient, 'documensoVdrNdaGatesF52', 'R33-F52'),
    f53: createFeatureStateRepository(prismaClient, 'documensoPart11GxpPacksF53', 'R33-F53'),
    f54: createFeatureStateRepository(prismaClient, 'documensoPaymentGatedSealsF54', 'R33-F54'),
    f55: createFeatureStateRepository(prismaClient, 'documensoHybridRoutingDagsF55', 'R33-F55'),
  };
};
