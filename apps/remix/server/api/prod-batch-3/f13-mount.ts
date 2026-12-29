import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';
import type { AtomicFeatureInsert } from '../../../../../core/prod-batch-1/prisma_repositories';
import { insertDelivery } from '../../../../../core/prod-batch-3/f13_enqueue';
import { type QueueConfig, queueConfig } from '../../../../../core/prod-batch-3/f13_subscriptions';
import {
  type Batch3PrismaClientLike,
  createBatch3PrismaRepositories,
} from '../../../../../core/prod-batch-3/prisma_repositories';
import { tenantFeatureGuard } from '../../../../../core/prod-foundation/feature-access';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF13CloudEventsBridgeRoute } from './f13-cloudevents-bridge';

export const createIsolatedF13App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch3PrismaClientLike;
  allowedOrigins?: readonly string[];
  queue?: QueueConfig;
  insertOutbox?: AtomicFeatureInsert;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch3PrismaRepositories(deps.prismaClient, deps.insertOutbox);
  const app = new Hono();

  app.route(
    '/',
    createF13CloudEventsBridgeRoute({
      authGuard: deps.authGuard,
      repository: repositories.f13,
      allowedOrigins: deps.allowedOrigins,
      queue: deps.queue,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF13Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = tenantFeatureGuard(createLiveDocumensoAuthGuard(envSource), 'R33-F13', envSource);
  const prismaClient = prisma as unknown as Batch3PrismaClientLike;

  return createIsolatedF13App({
    authGuard,
    prismaClient,
    queue: queueConfig(envSource),
    insertOutbox: insertDelivery(prisma),
    allowedOrigins: (envSource.DOCUMENSO_WEBHOOK_ORIGINS ?? '').split(',').map((value) => value.trim()),
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
