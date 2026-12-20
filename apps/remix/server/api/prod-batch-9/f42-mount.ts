import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch9PrismaClientLike,
  createBatch9PrismaRepositories,
} from '../../../../../core/prod-batch-9/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF42PadesLtvArchivalRoute } from './f42-pades-ltv-archival';

export const createIsolatedF42App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch9PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch9PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF42PadesLtvArchivalRoute({
      authGuard: deps.authGuard,
      repository: repositories.f42,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF42Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch9PrismaClientLike;

  return createIsolatedF42App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
