import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';
import {
  type Batch1PrismaClientLike,
  createBatch1PrismaRepositories,
} from '../../../../../core/prod-batch-1/prisma_repositories';
import { bindEnvelope } from '../../../../../core/prod-foundation/envelope-binding';
import { tenantFeatureGuard } from '../../../../../core/prod-foundation/feature-access';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF02ByoHsmRoute } from './f02-byo-hsm';

export const createIsolatedF02App = (deps: {
  authGuard: ProdAuthGuard;
  trust?: Record<string, string | undefined>;
  prismaClient: Batch1PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch1PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF02ByoHsmRoute({
      authGuard: deps.authGuard,
      repository: deps.trust ? bindEnvelope(app, 'R33-F02', deps.authGuard, repositories.f02) : repositories.f02,
      trust: deps.trust,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF02Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = tenantFeatureGuard(createLiveDocumensoAuthGuard(envSource), 'R33-F02', envSource);
  const prismaClient = prisma as unknown as Batch1PrismaClientLike;

  return createIsolatedF02App({
    authGuard,
    trust: envSource,
    prismaClient,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
