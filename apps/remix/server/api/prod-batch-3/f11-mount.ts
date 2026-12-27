import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';
import {
  type Batch3PrismaClientLike,
  createBatch3PrismaRepositories,
} from '../../../../../core/prod-batch-3/prisma_repositories';
import { tenantFeatureGuard } from '../../../../../core/prod-foundation/feature-access';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF11TelemetrySloRoute } from './f11-telemetry-slo';

export const createIsolatedF11App = (deps: {
  authGuard: ProdAuthGuard;
  telemetryEnv?: Record<string, string | undefined>;
  prismaClient: Batch3PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch3PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF11TelemetrySloRoute({
      authGuard: deps.authGuard,
      repository: repositories.f11,
      telemetryEnv: deps.telemetryEnv,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF11Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = tenantFeatureGuard(createLiveDocumensoAuthGuard(envSource), 'R33-F11', envSource);
  const prismaClient = prisma as unknown as Batch3PrismaClientLike;

  return createIsolatedF11App({
    authGuard,
    prismaClient,
    telemetryEnv: envSource,
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
