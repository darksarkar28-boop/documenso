import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch2PrismaClientLike,
  createBatch2PrismaRepositories,
} from '../../../../../core/prod-batch-2/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF08PaymentBulkSendRoute } from './f08-payment-bulk-send';

export const createIsolatedF08App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch2PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch2PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF08PaymentBulkSendRoute({
      authGuard: deps.authGuard,
      repository: repositories.f08,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF08Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch2PrismaClientLike;

  return createIsolatedF08App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
