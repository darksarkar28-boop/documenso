import {
  createFeatureStateRepository,
  type PrismaModelDelegate,
  type PrismaUsageLedgerDelegate,
  type Transactional,
} from '../prod-batch-1/prisma_repositories';

export type Batch8PrismaClientLike = Transactional<{
  documensoRegionalShardDirectoryF36: PrismaModelDelegate;
  documensoEcosystemFederationLinksF37: PrismaModelDelegate;
  documensoWebWorkspaceSessionsF38: PrismaModelDelegate;
  documensoDesktopSyncStateF39: PrismaModelDelegate;
  documensoPlatformIntegrationBindingsF40: PrismaModelDelegate;
  documensoProdUsageLedger: PrismaUsageLedgerDelegate;
}>;

export type Batch8ModelKey =
  | 'documensoRegionalShardDirectoryF36'
  | 'documensoEcosystemFederationLinksF37'
  | 'documensoWebWorkspaceSessionsF38'
  | 'documensoDesktopSyncStateF39'
  | 'documensoPlatformIntegrationBindingsF40';

export const createBatch8PrismaRepositories = (prismaClient: Batch8PrismaClientLike) => {
  return {
    f36: createFeatureStateRepository(prismaClient, 'documensoRegionalShardDirectoryF36', 'R33-F36'),
    f37: createFeatureStateRepository(prismaClient, 'documensoEcosystemFederationLinksF37', 'R33-F37'),
    f38: createFeatureStateRepository(prismaClient, 'documensoWebWorkspaceSessionsF38', 'R33-F38'),
    f39: createFeatureStateRepository(prismaClient, 'documensoDesktopSyncStateF39', 'R33-F39'),
    f40: createFeatureStateRepository(prismaClient, 'documensoPlatformIntegrationBindingsF40', 'R33-F40'),
  };
};
