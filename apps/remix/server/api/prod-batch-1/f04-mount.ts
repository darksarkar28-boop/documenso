import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch1PrismaClientLike,
  createBatch1PrismaRepositories,
} from '../../../../../core/prod-batch-1/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF04EmbeddedSdkRoute } from './f04-embedded-sdk';

export const createIsolatedF04App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch1PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch1PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF04EmbeddedSdkRoute({
      authGuard: deps.authGuard,
      repository: repositories.f04,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF04Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch1PrismaClientLike;

  return createIsolatedF04App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
