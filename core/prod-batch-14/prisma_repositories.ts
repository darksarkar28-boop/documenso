import {
  createFeatureStateRepository,
  type PrismaModelDelegate,
  type PrismaUsageLedgerDelegate,
  type Transactional,
} from '../prod-batch-1/prisma_repositories';

export type Batch14PrismaClientLike = Transactional<{
  documensoRebacBrandAclsF66: PrismaModelDelegate;
  documensoPublicVerifyChecksF67: PrismaModelDelegate;
  documensoMcpAgentSessionsF68: PrismaModelDelegate;
  documensoFunnelFrictionBiF69: PrismaModelDelegate;
  documensoBrandedMailersF70: PrismaModelDelegate;
  documensoProdUsageLedger: PrismaUsageLedgerDelegate;
}>;

export type Batch14ModelKey =
  | 'documensoRebacBrandAclsF66'
  | 'documensoPublicVerifyChecksF67'
  | 'documensoMcpAgentSessionsF68'
  | 'documensoFunnelFrictionBiF69'
  | 'documensoBrandedMailersF70';

export const createBatch14PrismaRepositories = (prismaClient: Batch14PrismaClientLike) => {
  return {
    f66: createFeatureStateRepository(prismaClient, 'documensoRebacBrandAclsF66', 'R33-F66'),
    f67: createFeatureStateRepository(prismaClient, 'documensoPublicVerifyChecksF67', 'R33-F67'),
    f68: createFeatureStateRepository(prismaClient, 'documensoMcpAgentSessionsF68', 'R33-F68'),
    f69: createFeatureStateRepository(prismaClient, 'documensoFunnelFrictionBiF69', 'R33-F69'),
    f70: createFeatureStateRepository(prismaClient, 'documensoBrandedMailersF70', 'R33-F70'),
  };
};
