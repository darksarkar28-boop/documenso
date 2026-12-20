import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch7PrismaClientLike,
  createBatch7PrismaRepositories,
} from '../../../../../core/prod-batch-7/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF31SovereignBundleRoute } from './f31-sovereign-bundle';

export const createIsolatedF31App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch7PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch7PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF31SovereignBundleRoute({
      authGuard: deps.authGuard,
      repository: repositories.f31,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF31Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch7PrismaClientLike;

  return createIsolatedF31App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
