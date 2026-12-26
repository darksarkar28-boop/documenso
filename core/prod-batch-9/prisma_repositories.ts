import {
  createFeatureStateRepository,
  type PrismaModelDelegate,
  type PrismaUsageLedgerDelegate,
  type Transactional,
} from '../prod-batch-1/prisma_repositories';

export type Batch9PrismaClientLike = Transactional<{
  documensoAcroformRendersF41: PrismaModelDelegate;
  documensoPadesLtvSealsF42: PrismaModelDelegate;
  documensoCscQesSessionsF43: PrismaModelDelegate;
  documensoAadhaarDscHubF44: PrismaModelDelegate;
  documensoByoHsmZeroExfilF45: PrismaModelDelegate;
  documensoProdUsageLedger: PrismaUsageLedgerDelegate;
}>;

export type Batch9ModelKey =
  | 'documensoAcroformRendersF41'
  | 'documensoPadesLtvSealsF42'
  | 'documensoCscQesSessionsF43'
  | 'documensoAadhaarDscHubF44'
  | 'documensoByoHsmZeroExfilF45';

export const createBatch9PrismaRepositories = (prismaClient: Batch9PrismaClientLike) => {
  return {
    f41: createFeatureStateRepository(prismaClient, 'documensoAcroformRendersF41', 'R33-F41'),
    f42: createFeatureStateRepository(prismaClient, 'documensoPadesLtvSealsF42', 'R33-F42'),
    f43: createFeatureStateRepository(prismaClient, 'documensoCscQesSessionsF43', 'R33-F43'),
    f44: createFeatureStateRepository(prismaClient, 'documensoAadhaarDscHubF44', 'R33-F44'),
    f45: createFeatureStateRepository(prismaClient, 'documensoByoHsmZeroExfilF45', 'R33-F45'),
  };
};
