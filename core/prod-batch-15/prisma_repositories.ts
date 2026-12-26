import {
  createFeatureStateRepository,
  type PrismaModelDelegate,
  type PrismaUsageLedgerDelegate,
  type Transactional,
} from '../prod-batch-1/prisma_repositories';

export type Batch15PrismaClientLike = Transactional<{
  documensoSovereignShardsF71: PrismaModelDelegate;
  documensoSealHankoWitnessF72: PrismaModelDelegate;
  documensoClmWorkflowBusF73: PrismaModelDelegate;
  documensoWcagSigningFlowsF74: PrismaModelDelegate;
  documensoMultilangLocalesF75: PrismaModelDelegate;
  documensoProdUsageLedger: PrismaUsageLedgerDelegate;
}>;

export type Batch15ModelKey =
  | 'documensoSovereignShardsF71'
  | 'documensoSealHankoWitnessF72'
  | 'documensoClmWorkflowBusF73'
  | 'documensoWcagSigningFlowsF74'
  | 'documensoMultilangLocalesF75';

export const createBatch15PrismaRepositories = (prismaClient: Batch15PrismaClientLike) => {
  return {
    f71: createFeatureStateRepository(prismaClient, 'documensoSovereignShardsF71', 'R33-F71'),
    f72: createFeatureStateRepository(prismaClient, 'documensoSealHankoWitnessF72', 'R33-F72'),
    f73: createFeatureStateRepository(prismaClient, 'documensoClmWorkflowBusF73', 'R33-F73'),
    f74: createFeatureStateRepository(prismaClient, 'documensoWcagSigningFlowsF74', 'R33-F74'),
    f75: createFeatureStateRepository(prismaClient, 'documensoMultilangLocalesF75', 'R33-F75'),
  };
};
