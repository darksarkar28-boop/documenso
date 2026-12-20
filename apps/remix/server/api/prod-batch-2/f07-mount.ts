import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch2PrismaClientLike,
  createBatch2PrismaRepositories,
} from '../../../../../core/prod-batch-2/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF07Cfr21PadesLtvRoute } from './f07-cfr21-pades-ltv';

export const createIsolatedF07App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch2PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch2PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF07Cfr21PadesLtvRoute({
      authGuard: deps.authGuard,
      repository: repositories.f07,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF07Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch2PrismaClientLike;

  return createIsolatedF07App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
