import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';

import {
  type Batch16PrismaClientLike,
  createBatch16PrismaRepositories,
} from '../../../../../core/prod-batch-16/prisma_repositories';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF76TauriPkcs11Route } from './f76-tauri-pkcs11-signer';

export const createIsolatedF76App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch16PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch16PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF76TauriPkcs11Route({
      authGuard: deps.authGuard,
      repository: repositories.f76,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF76Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = createLiveDocumensoAuthGuard(envSource);
  const prismaClient = prisma as unknown as Batch16PrismaClientLike;

  return createIsolatedF76App({
    authGuard,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
