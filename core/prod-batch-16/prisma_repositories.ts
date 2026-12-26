import {
  createFeatureStateRepository,
  type PrismaModelDelegate,
  type PrismaUsageLedgerDelegate,
  type Transactional,
} from '../prod-batch-1/prisma_repositories';

export type Batch16PrismaClientLike = Transactional<{
  documensoTauriPkcs11F76: PrismaModelDelegate;
  documensoAirgapHelmF77: PrismaModelDelegate;
  documensoMigratorF78: PrismaModelDelegate;
  documensoOpenWeightAiF79: PrismaModelDelegate;
  documensoAutonomousNlAiF80: PrismaModelDelegate;
  documensoProdUsageLedger: PrismaUsageLedgerDelegate;
}>;

export type Batch16ModelKey =
  | 'documensoTauriPkcs11F76'
  | 'documensoAirgapHelmF77'
  | 'documensoMigratorF78'
  | 'documensoOpenWeightAiF79'
  | 'documensoAutonomousNlAiF80';

export const createBatch16PrismaRepositories = (prismaClient: Batch16PrismaClientLike) => {
  return {
    f76: createFeatureStateRepository(prismaClient, 'documensoTauriPkcs11F76', 'R33-F76'),
    f77: createFeatureStateRepository(prismaClient, 'documensoAirgapHelmF77', 'R33-F77'),
    f78: createFeatureStateRepository(prismaClient, 'documensoMigratorF78', 'R33-F78'),
    f79: createFeatureStateRepository(prismaClient, 'documensoOpenWeightAiF79', 'R33-F79'),
    f80: createFeatureStateRepository(prismaClient, 'documensoAutonomousNlAiF80', 'R33-F80'),
  };
};
