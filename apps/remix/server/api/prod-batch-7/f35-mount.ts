import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch7PrismaClientLike,
  createBatch7PrismaRepositories,
} from '../../../../../core/prod-batch-7/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF35AutonomousAgentV2Route } from './f35-autonomous-agent-v2';

export const createIsolatedF35App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch7PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch7PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF35AutonomousAgentV2Route({
      authGuard: deps.authGuard,
      repository: repositories.f35,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF35Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch7PrismaClientLike;

  return createIsolatedF35App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
