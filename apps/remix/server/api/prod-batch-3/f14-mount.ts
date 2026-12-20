import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch3PrismaClientLike,
  createBatch3PrismaRepositories,
} from '../../../../../core/prod-batch-3/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF14HybridSearchRoute } from './f14-hybrid-search';

export const createIsolatedF14App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch3PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch3PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF14HybridSearchRoute({
      authGuard: deps.authGuard,
      repository: repositories.f14,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF14Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch3PrismaClientLike;

  return createIsolatedF14App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
