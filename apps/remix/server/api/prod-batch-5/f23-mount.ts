import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch5PrismaClientLike,
  createBatch5PrismaRepositories,
} from '../../../../../core/prod-batch-5/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF23EmbeddedAnalyticsRoute } from './f23-embedded-analytics';

export const createIsolatedF23App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch5PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch5PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF23EmbeddedAnalyticsRoute({
      authGuard: deps.authGuard,
      repository: repositories.f23,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF23Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch5PrismaClientLike;

  return createIsolatedF23App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
