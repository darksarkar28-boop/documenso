import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch16PrismaClientLike,
  createBatch16PrismaRepositories,
} from '../../../../../core/prod-batch-16/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF80AutonomousNlAiRoute } from './f80-autonomous-nl-ai-execution';

export const createIsolatedF80App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch16PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch16PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF80AutonomousNlAiRoute({
      authGuard: deps.authGuard,
      repository: repositories.f80,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF80Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch16PrismaClientLike;

  return createIsolatedF80App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
