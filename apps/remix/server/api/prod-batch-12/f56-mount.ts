import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch12PrismaClientLike,
  createBatch12PrismaRepositories,
} from '../../../../../core/prod-batch-12/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF56BulkCsvEnvelopeRoute } from './f56-bulk-csv-envelope-engine';

export const createIsolatedF56App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch12PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch12PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF56BulkCsvEnvelopeRoute({
      authGuard: deps.authGuard,
      repository: repositories.f56,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF56Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch12PrismaClientLike;

  return createIsolatedF56App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
