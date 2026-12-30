import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';
import { type PlacementProvider, r38Provider } from '../../../../../core/prod-batch-1/f03_r38';
import {
  type Batch1PrismaClientLike,
  createBatch1PrismaRepositories,
} from '../../../../../core/prod-batch-1/prisma_repositories';
import { bindEnvelope } from '../../../../../core/prod-foundation/envelope-binding';
import { tenantFeatureGuard } from '../../../../../core/prod-foundation/feature-access';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard } from '../prod-auth-guard';
import { createF03AutoFieldsRoute } from './f03-auto-fields';

export const createIsolatedF03App = (deps: {
  authGuard: ProdAuthGuard;
  enforceEnvelope?: boolean;
  provider?: PlacementProvider;
  prismaClient: Batch1PrismaClientLike;
}): Hono => {
  const repositories = createBatch1PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF03AutoFieldsRoute({
      authGuard: deps.authGuard,
      provider: deps.enforceEnvelope ? deps.provider : undefined,
      repository: deps.enforceEnvelope
        ? bindEnvelope(app, 'R33-F03', deps.authGuard, repositories.f03, {
            livePlacementLookup: Object.is(deps.prismaClient, prisma),
          })
        : repositories.f03,
    }),
  );

  return app;
};

export const createLiveF03Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = tenantFeatureGuard(createLiveDocumensoAuthGuard(envSource), 'R33-F03', envSource);
  const prismaClient = prisma as unknown as Batch1PrismaClientLike;

  return createIsolatedF03App({
    authGuard,
    prismaClient,
    enforceEnvelope: true,
    provider: r38Provider(envSource),
  });
};
