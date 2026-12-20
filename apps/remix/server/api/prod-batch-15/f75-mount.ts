import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch15PrismaClientLike,
  createBatch15PrismaRepositories,
} from '../../../../../core/prod-batch-15/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF75MultiLanguageRoute } from './f75-multilanguage-signer-ux';

export const createIsolatedF75App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch15PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch15PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF75MultiLanguageRoute({
      authGuard: deps.authGuard,
      repository: repositories.f75,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF75Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch15PrismaClientLike;

  return createIsolatedF75App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
