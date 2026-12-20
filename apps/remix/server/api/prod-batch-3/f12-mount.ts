import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch3PrismaClientLike,
  createBatch3PrismaRepositories,
} from '../../../../../core/prod-batch-3/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF12McpGatewayRoute } from './f12-mcp-gateway';

export const createIsolatedF12App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch3PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch3PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF12McpGatewayRoute({
      authGuard: deps.authGuard,
      repository: repositories.f12,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF12Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch3PrismaClientLike;

  return createIsolatedF12App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
