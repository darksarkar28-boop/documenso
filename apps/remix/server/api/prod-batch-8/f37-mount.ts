import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch8PrismaClientLike,
  createBatch8PrismaRepositories,
} from '../../../../../core/prod-batch-8/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF37FederatedSharingRoute } from './f37-federated-sharing';

export const createIsolatedF37App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch8PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch8PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF37FederatedSharingRoute({
      authGuard: deps.authGuard,
      repository: repositories.f37,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF37Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch8PrismaClientLike;

  return createIsolatedF37App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
