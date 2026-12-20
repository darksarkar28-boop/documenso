import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch9PrismaClientLike,
  createBatch9PrismaRepositories,
} from '../../../../../core/prod-batch-9/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF43EidasQesCscV2Route } from './f43-eidas-qes-csc-v2';

export const createIsolatedF43App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch9PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch9PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF43EidasQesCscV2Route({
      authGuard: deps.authGuard,
      repository: repositories.f43,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF43Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch9PrismaClientLike;

  return createIsolatedF43App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
