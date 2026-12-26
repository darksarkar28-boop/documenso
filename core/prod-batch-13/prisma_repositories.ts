import {
  createFeatureStateRepository,
  type PrismaModelDelegate,
  type PrismaUsageLedgerDelegate,
  type Transactional,
} from '../prod-batch-1/prisma_repositories';

export type Batch13PrismaClientLike = Transactional<{
  documensoClauseAssembliesF61: PrismaModelDelegate;
  documensoMobileReflowSessionsF62: PrismaModelDelegate;
  documensoConsentPacksF63: PrismaModelDelegate;
  documensoPowerformKiosksF64: PrismaModelDelegate;
  documensoProofAttachmentsF65: PrismaModelDelegate;
  documensoProdUsageLedger: PrismaUsageLedgerDelegate;
}>;

export type Batch13ModelKey =
  | 'documensoClauseAssembliesF61'
  | 'documensoMobileReflowSessionsF62'
  | 'documensoConsentPacksF63'
  | 'documensoPowerformKiosksF64'
  | 'documensoProofAttachmentsF65';

export const createBatch13PrismaRepositories = (prismaClient: Batch13PrismaClientLike) => {
  return {
    f61: createFeatureStateRepository(prismaClient, 'documensoClauseAssembliesF61', 'R33-F61'),
    f62: createFeatureStateRepository(prismaClient, 'documensoMobileReflowSessionsF62', 'R33-F62'),
    f63: createFeatureStateRepository(prismaClient, 'documensoConsentPacksF63', 'R33-F63'),
    f64: createFeatureStateRepository(prismaClient, 'documensoPowerformKiosksF64', 'R33-F64'),
    f65: createFeatureStateRepository(prismaClient, 'documensoProofAttachmentsF65', 'R33-F65'),
  };
};
