import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch4PrismaClientLike,
  createBatch4PrismaRepositories,
} from '../../../../../core/prod-batch-4/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF19OnboardingImporterRoute } from './f19-onboarding-importer';

export const createIsolatedF19App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch4PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch4PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF19OnboardingImporterRoute({
      authGuard: deps.authGuard,
      repository: repositories.f19,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF19Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch4PrismaClientLike;

  return createIsolatedF19App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
