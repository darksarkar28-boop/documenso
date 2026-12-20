import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch7PrismaClientLike,
  createBatch7PrismaRepositories,
} from '../../../../../core/prod-batch-7/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF33I18nComplianceRoute } from './f33-i18n-compliance';

export const createIsolatedF33App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch7PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch7PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF33I18nComplianceRoute({
      authGuard: deps.authGuard,
      repository: repositories.f33,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF33Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch7PrismaClientLike;

  return createIsolatedF33App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
