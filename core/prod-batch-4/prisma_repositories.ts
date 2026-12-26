import {
  createFeatureStateRepository,
  type PrismaModelDelegate,
  type PrismaUsageLedgerDelegate,
  type Transactional,
} from '../prod-batch-1/prisma_repositories';

export type Batch4PrismaClientLike = Transactional<{
  documensoApiKeyGrantsF16: PrismaModelDelegate;
  documensoStoragePartitionCatalogF17: PrismaModelDelegate;
  documensoSecurityAuditLedgerF18: PrismaModelDelegate;
  documensoOnboardingProgressF19: PrismaModelDelegate;
  documensoBillingEntitlementsF20: PrismaModelDelegate;
  documensoProdUsageLedger: PrismaUsageLedgerDelegate;
}>;

export type Batch4ModelKey =
  | 'documensoApiKeyGrantsF16'
  | 'documensoStoragePartitionCatalogF17'
  | 'documensoSecurityAuditLedgerF18'
  | 'documensoOnboardingProgressF19'
  | 'documensoBillingEntitlementsF20';

export const createBatch4PrismaRepositories = (prismaClient: Batch4PrismaClientLike) => {
  return {
    f16: createFeatureStateRepository(prismaClient, 'documensoApiKeyGrantsF16', 'R33-F16'),
    f17: createFeatureStateRepository(prismaClient, 'documensoStoragePartitionCatalogF17', 'R33-F17'),
    f18: createFeatureStateRepository(prismaClient, 'documensoSecurityAuditLedgerF18', 'R33-F18'),
    f19: createFeatureStateRepository(prismaClient, 'documensoOnboardingProgressF19', 'R33-F19'),
    f20: createFeatureStateRepository(prismaClient, 'documensoBillingEntitlementsF20', 'R33-F20'),
  };
};
