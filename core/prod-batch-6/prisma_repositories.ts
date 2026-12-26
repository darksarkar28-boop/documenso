import {
  createFeatureStateRepository,
  type PrismaModelDelegate,
  type PrismaUsageLedgerDelegate,
  type Transactional,
} from '../prod-batch-1/prisma_repositories';

export type Batch6PrismaClientLike = Transactional<{
  documensoCommsDeliveryLogF26: PrismaModelDelegate;
  documensoEnterpriseScimSyncF27: PrismaModelDelegate;
  documensoGraphSyncEntitiesF28: PrismaModelDelegate;
  documensoAudioMediaSessionsF29: PrismaModelDelegate;
  documensoOcrExtractionJobsF30: PrismaModelDelegate;
  documensoProdUsageLedger: PrismaUsageLedgerDelegate;
}>;

export type Batch6ModelKey =
  | 'documensoCommsDeliveryLogF26'
  | 'documensoEnterpriseScimSyncF27'
  | 'documensoGraphSyncEntitiesF28'
  | 'documensoAudioMediaSessionsF29'
  | 'documensoOcrExtractionJobsF30';

export const createBatch6PrismaRepositories = (prismaClient: Batch6PrismaClientLike) => {
  return {
    f26: createFeatureStateRepository(prismaClient, 'documensoCommsDeliveryLogF26', 'R33-F26'),
    f27: createFeatureStateRepository(prismaClient, 'documensoEnterpriseScimSyncF27', 'R33-F27'),
    f28: createFeatureStateRepository(prismaClient, 'documensoGraphSyncEntitiesF28', 'R33-F28'),
    f29: createFeatureStateRepository(prismaClient, 'documensoAudioMediaSessionsF29', 'R33-F29'),
    f30: createFeatureStateRepository(prismaClient, 'documensoOcrExtractionJobsF30', 'R33-F30'),
  };
};
