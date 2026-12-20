import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch14PrismaClientLike,
  createBatch14PrismaRepositories,
} from '../../../../../core/prod-batch-14/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF67PublicVerifyRoute } from './f67-public-verify-portal';

export const createIsolatedF67App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch14PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch14PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF67PublicVerifyRoute({
      authGuard: deps.authGuard,
      repository: repositories.f67,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF67Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch14PrismaClientLike;

  return createIsolatedF67App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
