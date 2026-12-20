import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch11PrismaClientLike,
  createBatch11PrismaRepositories,
} from '../../../../../core/prod-batch-11/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF55HybridRoutingDagRoute } from './f55-hybrid-routing-dag';

export const createIsolatedF55App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch11PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch11PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF55HybridRoutingDagRoute({
      authGuard: deps.authGuard,
      repository: repositories.f55,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF55Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch11PrismaClientLike;

  return createIsolatedF55App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
