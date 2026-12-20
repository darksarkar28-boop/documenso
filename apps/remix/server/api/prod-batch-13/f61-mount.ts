import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch13PrismaClientLike,
  createBatch13PrismaRepositories,
} from '../../../../../core/prod-batch-13/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF61ClauseAssemblyRoute } from './f61-clause-library-assembly';

export const createIsolatedF61App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch13PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch13PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF61ClauseAssemblyRoute({
      authGuard: deps.authGuard,
      repository: repositories.f61,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF61Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch13PrismaClientLike;

  return createIsolatedF61App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
