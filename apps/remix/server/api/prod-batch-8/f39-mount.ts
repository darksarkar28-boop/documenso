import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch8PrismaClientLike,
  createBatch8PrismaRepositories,
} from '../../../../../core/prod-batch-8/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF39DesktopAppRoute } from './f39-desktop-app';

export const createIsolatedF39App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch8PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch8PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF39DesktopAppRoute({
      authGuard: deps.authGuard,
      repository: repositories.f39,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF39Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch8PrismaClientLike;

  return createIsolatedF39App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
