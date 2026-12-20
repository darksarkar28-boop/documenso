import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch4PrismaClientLike,
  createBatch4PrismaRepositories,
} from '../../../../../core/prod-batch-4/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF16SdkApiGrantsRoute } from './f16-sdk-api-grants';

export const createIsolatedF16App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch4PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch4PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF16SdkApiGrantsRoute({
      authGuard: deps.authGuard,
      repository: repositories.f16,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF16Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch4PrismaClientLike;

  return createIsolatedF16App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
