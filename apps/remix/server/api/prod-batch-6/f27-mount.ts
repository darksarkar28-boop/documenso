import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch6PrismaClientLike,
  createBatch6PrismaRepositories,
} from '../../../../../core/prod-batch-6/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF27SsoScimRoute } from './f27-sso-scim';

export const createIsolatedF27App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch6PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch6PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF27SsoScimRoute({
      authGuard: deps.authGuard,
      repository: repositories.f27,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF27Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch6PrismaClientLike;

  return createIsolatedF27App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
