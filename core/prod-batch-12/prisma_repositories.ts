import {
  createFeatureStateRepository,
  type PrismaModelDelegate,
  type PrismaUsageLedgerDelegate,
  type Transactional,
} from '../prod-batch-1/prisma_repositories';

export type Batch12PrismaClientLike = Transactional<{
  documensoBulkCsvBatchesF56: PrismaModelDelegate;
  documensoSignerMfaAttestF57: PrismaModelDelegate;
  documensoRonSessionsF58: PrismaModelDelegate;
  documensoE2eeVaultItemsF59: PrismaModelDelegate;
  documensoObligationRadarsF60: PrismaModelDelegate;
  documensoProdUsageLedger: PrismaUsageLedgerDelegate;
}>;

export type Batch12ModelKey =
  | 'documensoBulkCsvBatchesF56'
  | 'documensoSignerMfaAttestF57'
  | 'documensoRonSessionsF58'
  | 'documensoE2eeVaultItemsF59'
  | 'documensoObligationRadarsF60';

export const createBatch12PrismaRepositories = (prismaClient: Batch12PrismaClientLike) => {
  return {
    f56: createFeatureStateRepository(prismaClient, 'documensoBulkCsvBatchesF56', 'R33-F56'),
    f57: createFeatureStateRepository(prismaClient, 'documensoSignerMfaAttestF57', 'R33-F57'),
    f58: createFeatureStateRepository(prismaClient, 'documensoRonSessionsF58', 'R33-F58'),
    f59: createFeatureStateRepository(prismaClient, 'documensoE2eeVaultItemsF59', 'R33-F59'),
    f60: createFeatureStateRepository(prismaClient, 'documensoObligationRadarsF60', 'R33-F60'),
  };
};
