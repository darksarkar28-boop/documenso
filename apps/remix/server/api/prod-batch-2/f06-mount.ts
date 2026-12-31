import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';
import { type QueryPolicy, queryPolicy } from '../../../../../core/prod-batch-2/f06_query';
import {
  type Batch2PrismaClientLike,
  createBatch2PrismaRepositories,
} from '../../../../../core/prod-batch-2/prisma_repositories';
import { bindEnvelope } from '../../../../../core/prod-foundation/envelope-binding';
import { tenantFeatureGuard } from '../../../../../core/prod-foundation/feature-access';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { applyToDraft } from './f06-apply';
import { createF06DynamicFieldsRoute } from './f06-dynamic-fields';

export const createIsolatedF06App = (deps: {
  authGuard: ProdAuthGuard;
  enforceEnvelope?: boolean;
  policy?: QueryPolicy;
  prismaClient: Batch2PrismaClientLike;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch2PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF06DynamicFieldsRoute({
      apply: deps.enforceEnvelope ? applyToDraft : undefined,
      authGuard: deps.authGuard,
      policy: deps.policy,
      repository: deps.enforceEnvelope
        ? bindEnvelope(app, 'R33-F06', deps.authGuard, repositories.f06)
        : repositories.f06,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF06Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = tenantFeatureGuard(createLiveDocumensoAuthGuard(envSource), 'R33-F06', envSource);
  const prismaClient = prisma as unknown as Batch2PrismaClientLike;

  return createIsolatedF06App({
    authGuard,
    prismaClient,
    enforceEnvelope: true,
    policy: queryPolicy(envSource),
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
