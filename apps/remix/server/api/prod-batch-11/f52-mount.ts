import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch11PrismaClientLike,
  createBatch11PrismaRepositories,
} from '../../../../../core/prod-batch-11/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF52VdrNdaUnlockGateRoute } from './f52-vdr-nda-unlock-gate';

export const createIsolatedF52App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch11PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch11PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF52VdrNdaUnlockGateRoute({
      authGuard: deps.authGuard,
      repository: repositories.f52,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF52Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch11PrismaClientLike;

  return createIsolatedF52App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
