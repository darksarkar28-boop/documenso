import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch3PrismaClientLike,
  createBatch3PrismaRepositories,
} from '../../../../../core/prod-batch-3/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF15CiQualitySuiteRoute } from './f15-ci-quality-suite';

export const createIsolatedF15App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch3PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch3PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF15CiQualitySuiteRoute({
      authGuard: deps.authGuard,
      repository: repositories.f15,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF15Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch3PrismaClientLike;

  return createIsolatedF15App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
