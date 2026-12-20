import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch12PrismaClientLike,
  createBatch12PrismaRepositories,
} from '../../../../../core/prod-batch-12/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF57SignerMfaRoute } from './f57-signer-mfa-gov-id';

export const createIsolatedF57App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch12PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch12PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF57SignerMfaRoute({
      authGuard: deps.authGuard,
      repository: repositories.f57,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF57Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch12PrismaClientLike;

  return createIsolatedF57App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
