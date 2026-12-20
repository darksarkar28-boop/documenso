import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch10PrismaClientLike,
  createBatch10PrismaRepositories,
} from '../../../../../core/prod-batch-10/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF48OcrFieldAutoPlacementRoute } from './f48-ocr-field-auto-placement';

export const createIsolatedF48App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch10PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch10PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF48OcrFieldAutoPlacementRoute({
      authGuard: deps.authGuard,
      repository: repositories.f48,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF48Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch10PrismaClientLike;

  return createIsolatedF48App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
