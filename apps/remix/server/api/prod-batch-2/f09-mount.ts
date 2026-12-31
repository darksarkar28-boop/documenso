import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';
import {
  type Batch2PrismaClientLike,
  createBatch2PrismaRepositories,
} from '../../../../../core/prod-batch-2/prisma_repositories';
import { tenantFeatureGuard } from '../../../../../core/prod-foundation/feature-access';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF09RebacIsolationRoute } from './f09-rebac-isolation';

export const createIsolatedF09App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch2PrismaClientLike;
  getSigningSecret: () => string;
  spiceEnv?: Record<string, string | undefined>;
}): Hono => {
  const repositories = createBatch2PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF09RebacIsolationRoute({
      authGuard: deps.authGuard,
      repository: repositories.f09,
      spiceEnv: deps.spiceEnv,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF09Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = tenantFeatureGuard(createLiveDocumensoAuthGuard(envSource), 'R33-F09', envSource);
  const prismaClient = prisma as unknown as Batch2PrismaClientLike;

  return createIsolatedF09App({
    authGuard,
    prismaClient,
    spiceEnv: envSource,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
