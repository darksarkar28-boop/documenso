import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch10PrismaClientLike,
  createBatch10PrismaRepositories,
} from '../../../../../core/prod-batch-10/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF49EmbeddedSigningSdkRoute } from './f49-embedded-signing-sdk';

export const createIsolatedF49App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch10PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch10PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF49EmbeddedSigningSdkRoute({
      authGuard: deps.authGuard,
      repository: repositories.f49,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF49Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch10PrismaClientLike;

  return createIsolatedF49App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
