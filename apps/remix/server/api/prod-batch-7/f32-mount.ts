import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch7PrismaClientLike,
  createBatch7PrismaRepositories,
} from '../../../../../core/prod-batch-7/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF32PluginRuntimeRoute } from './f32-plugin-runtime';

export const createIsolatedF32App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch7PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch7PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF32PluginRuntimeRoute({
      authGuard: deps.authGuard,
      repository: repositories.f32,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF32Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch7PrismaClientLike;

  return createIsolatedF32App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
