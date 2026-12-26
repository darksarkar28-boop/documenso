import {
  createFeatureStateRepository,
  type PrismaModelDelegate,
  type PrismaUsageLedgerDelegate,
  type Transactional,
} from '../prod-batch-1/prisma_repositories';

export type Batch2PrismaClientLike = Transactional<{
  documensoCoreF06StateF06: PrismaModelDelegate;
  documensoCoreF07StateF07: PrismaModelDelegate;
  documensoCoreF08StateF08: PrismaModelDelegate;
  documensoReliabilityIncidentsF09: PrismaModelDelegate;
  documensoAiRoutingTracesF10: PrismaModelDelegate;
  documensoProdUsageLedger: PrismaUsageLedgerDelegate;
}>;

export type Batch2ModelKey =
  | 'documensoCoreF06StateF06'
  | 'documensoCoreF07StateF07'
  | 'documensoCoreF08StateF08'
  | 'documensoReliabilityIncidentsF09'
  | 'documensoAiRoutingTracesF10';

export const createBatch2PrismaRepositories = (prismaClient: Batch2PrismaClientLike) => {
  return {
    f06: createFeatureStateRepository(prismaClient, 'documensoCoreF06StateF06', 'R33-F06'),
    f07: createFeatureStateRepository(prismaClient, 'documensoCoreF07StateF07', 'R33-F07'),
    f08: createFeatureStateRepository(prismaClient, 'documensoCoreF08StateF08', 'R33-F08'),
    f09: createFeatureStateRepository(prismaClient, 'documensoReliabilityIncidentsF09', 'R33-F09'),
    f10: createFeatureStateRepository(prismaClient, 'documensoAiRoutingTracesF10', 'R33-F10'),
  };
};
