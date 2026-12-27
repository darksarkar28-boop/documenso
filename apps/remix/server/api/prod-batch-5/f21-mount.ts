import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';
import { type BenchmarkCache, connectBenchmarkCache } from '../../../../../core/prod-batch-5/f21_cache';
import {
  type Batch5PrismaClientLike,
  createBatch5PrismaRepositories,
} from '../../../../../core/prod-batch-5/prisma_repositories';
import { tenantFeatureGuard } from '../../../../../core/prod-foundation/feature-access';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF21EdgeCachingRoute } from './f21-edge-caching';

export const createIsolatedF21App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch5PrismaClientLike;
  cache?: BenchmarkCache;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch5PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF21EdgeCachingRoute({
      authGuard: deps.authGuard,
      repository: repositories.f21,
      cache: deps.cache,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF21Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = tenantFeatureGuard(createLiveDocumensoAuthGuard(envSource), 'R33-F21', envSource);
  const prismaClient = prisma as unknown as Batch5PrismaClientLike;

  return createIsolatedF21App({
    authGuard,
    prismaClient,
    cache: connectBenchmarkCache(envSource),
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
