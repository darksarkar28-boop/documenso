import {
  createFeatureStateRepository,
  type PrismaModelDelegate,
  type PrismaUsageLedgerDelegate,
  type Transactional,
} from '../prod-batch-1/prisma_repositories';

export type Batch10PrismaClientLike = Transactional<{
  documensoCrdtRedlineSessionsF46: PrismaModelDelegate;
  documensoPlaybookRiskAuditsF47: PrismaModelDelegate;
  documensoOcrFieldPlacementsF48: PrismaModelDelegate;
  documensoEmbeddedSigningSdksF49: PrismaModelDelegate;
  documensoConditionalClmRulesF50: PrismaModelDelegate;
  documensoProdUsageLedger: PrismaUsageLedgerDelegate;
}>;

export type Batch10ModelKey =
  | 'documensoCrdtRedlineSessionsF46'
  | 'documensoPlaybookRiskAuditsF47'
  | 'documensoOcrFieldPlacementsF48'
  | 'documensoEmbeddedSigningSdksF49'
  | 'documensoConditionalClmRulesF50';

export const createBatch10PrismaRepositories = (prismaClient: Batch10PrismaClientLike) => {
  return {
    f46: createFeatureStateRepository(prismaClient, 'documensoCrdtRedlineSessionsF46', 'R33-F46'),
    f47: createFeatureStateRepository(prismaClient, 'documensoPlaybookRiskAuditsF47', 'R33-F47'),
    f48: createFeatureStateRepository(prismaClient, 'documensoOcrFieldPlacementsF48', 'R33-F48'),
    f49: createFeatureStateRepository(prismaClient, 'documensoEmbeddedSigningSdksF49', 'R33-F49'),
    f50: createFeatureStateRepository(prismaClient, 'documensoConditionalClmRulesF50', 'R33-F50'),
  };
};
