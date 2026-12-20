import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch12PrismaClientLike,
  createBatch12PrismaRepositories,
} from '../../../../../core/prod-batch-12/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF60ObligationRadarRoute } from './f60-obligation-renewal-radar';

export const createIsolatedF60App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch12PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch12PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF60ObligationRadarRoute({
      authGuard: deps.authGuard,
      repository: repositories.f60,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF60Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch12PrismaClientLike;

  return createIsolatedF60App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
