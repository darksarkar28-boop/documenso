import {
  createFeatureStateRepository,
  type PrismaModelDelegate,
  type PrismaUsageLedgerDelegate,
  type Transactional,
} from '../prod-batch-1/prisma_repositories';

export type Batch7PrismaClientLike = Transactional<{
  documensoDeploymentReleaseMetaF31: PrismaModelDelegate;
  documensoInstalledExtensionsF32: PrismaModelDelegate;
  documensoI18nOverrideBundlesF33: PrismaModelDelegate;
  documensoMobileSyncCursorsF34: PrismaModelDelegate;
  documensoAutonomousAgentRunsF35: PrismaModelDelegate;
  documensoProdUsageLedger: PrismaUsageLedgerDelegate;
}>;

export type Batch7ModelKey =
  | 'documensoDeploymentReleaseMetaF31'
  | 'documensoInstalledExtensionsF32'
  | 'documensoI18nOverrideBundlesF33'
  | 'documensoMobileSyncCursorsF34'
  | 'documensoAutonomousAgentRunsF35';

export const createBatch7PrismaRepositories = (prismaClient: Batch7PrismaClientLike) => {
  return {
    f31: createFeatureStateRepository(prismaClient, 'documensoDeploymentReleaseMetaF31', 'R33-F31'),
    f32: createFeatureStateRepository(prismaClient, 'documensoInstalledExtensionsF32', 'R33-F32'),
    f33: createFeatureStateRepository(prismaClient, 'documensoI18nOverrideBundlesF33', 'R33-F33'),
    f34: createFeatureStateRepository(prismaClient, 'documensoMobileSyncCursorsF34', 'R33-F34'),
    f35: createFeatureStateRepository(prismaClient, 'documensoAutonomousAgentRunsF35', 'R33-F35'),
  };
};
