import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch5PrismaClientLike,
  createBatch5PrismaRepositories,
} from '../../../../../core/prod-batch-5/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF25FeatureFlagsRoute } from './f25-feature-flags';

export const createIsolatedF25App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch5PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch5PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF25FeatureFlagsRoute({
      authGuard: deps.authGuard,
      repository: repositories.f25,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF25Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch5PrismaClientLike;

  return createIsolatedF25App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
