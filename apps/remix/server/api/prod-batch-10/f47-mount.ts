import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch10PrismaClientLike,
  createBatch10PrismaRepositories,
} from '../../../../../core/prod-batch-10/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF47PlaybookRiskCopilotRoute } from './f47-playbook-risk-copilot';

export const createIsolatedF47App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch10PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch10PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF47PlaybookRiskCopilotRoute({
      authGuard: deps.authGuard,
      repository: repositories.f47,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF47Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch10PrismaClientLike;

  return createIsolatedF47App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
