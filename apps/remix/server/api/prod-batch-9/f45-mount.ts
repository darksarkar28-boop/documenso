import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch9PrismaClientLike,
  createBatch9PrismaRepositories,
} from '../../../../../core/prod-batch-9/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF45ByoHsmZeroExfilRoute } from './f45-byo-hsm-zero-exfil';

export const createIsolatedF45App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch9PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch9PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF45ByoHsmZeroExfilRoute({
      authGuard: deps.authGuard,
      repository: repositories.f45,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF45Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch9PrismaClientLike;

  return createIsolatedF45App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
