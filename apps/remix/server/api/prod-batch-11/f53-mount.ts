import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch11PrismaClientLike,
  createBatch11PrismaRepositories,
} from '../../../../../core/prod-batch-11/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF53Part11GxpValidationRoute } from './f53-part11-gxp-validation';

export const createIsolatedF53App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch11PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch11PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF53Part11GxpValidationRoute({
      authGuard: deps.authGuard,
      repository: repositories.f53,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF53Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch11PrismaClientLike;

  return createIsolatedF53App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
