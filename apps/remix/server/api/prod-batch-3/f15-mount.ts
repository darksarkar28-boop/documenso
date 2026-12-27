import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';
import {
  type Batch3PrismaClientLike,
  createBatch3PrismaRepositories,
} from '../../../../../core/prod-batch-3/prisma_repositories';
import { tenantFeatureGuard } from '../../../../../core/prod-foundation/feature-access';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF15CiQualitySuiteRoute } from './f15-ci-quality-suite';

export const createIsolatedF15App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch3PrismaClientLike;
  verificationKey?: string;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch3PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF15CiQualitySuiteRoute({
      authGuard: deps.authGuard,
      repository: repositories.f15,
      verificationKey: deps.verificationKey,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF15Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = tenantFeatureGuard(createLiveDocumensoAuthGuard(envSource), 'R33-F15', envSource);
  const prismaClient = prisma as unknown as Batch3PrismaClientLike;

  return createIsolatedF15App({
    authGuard,
    prismaClient,
    verificationKey: envSource.DOCUMENSO_CI_VERIFICATION_KEY,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
