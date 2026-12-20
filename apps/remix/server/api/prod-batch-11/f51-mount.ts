import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch11PrismaClientLike,
  createBatch11PrismaRepositories,
} from '../../../../../core/prod-batch-11/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF51CrmDealSignatureRoute } from './f51-crm-deal-signature';

export const createIsolatedF51App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch11PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch11PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF51CrmDealSignatureRoute({
      authGuard: deps.authGuard,
      repository: repositories.f51,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF51Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch11PrismaClientLike;

  return createIsolatedF51App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
