import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';
import { createArchiveVerifier, type VerifyArchive } from '../../../../../core/prod-batch-4/f17_archive';
import {
  type Batch4PrismaClientLike,
  createBatch4PrismaRepositories,
} from '../../../../../core/prod-batch-4/prisma_repositories';
import { tenantFeatureGuard } from '../../../../../core/prod-foundation/feature-access';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF17StoragePartitionsRoute } from './f17-storage-partitions';

export const createIsolatedF17App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch4PrismaClientLike;
  verifyArchive?: VerifyArchive;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch4PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF17StoragePartitionsRoute({
      authGuard: deps.authGuard,
      repository: repositories.f17,
      verifyArchive: deps.verifyArchive,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF17Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = tenantFeatureGuard(createLiveDocumensoAuthGuard(envSource), 'R33-F17', envSource);
  const prismaClient = prisma as unknown as Batch4PrismaClientLike;

  return createIsolatedF17App({
    authGuard,
    prismaClient,
    verifyArchive: createArchiveVerifier(envSource),
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
