import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch14PrismaClientLike,
  createBatch14PrismaRepositories,
} from '../../../../../core/prod-batch-14/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF68McpContractingRoute } from './f68-mcp-agentic-contracting';

export const createIsolatedF68App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch14PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch14PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF68McpContractingRoute({
      authGuard: deps.authGuard,
      repository: repositories.f68,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF68Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch14PrismaClientLike;

  return createIsolatedF68App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
