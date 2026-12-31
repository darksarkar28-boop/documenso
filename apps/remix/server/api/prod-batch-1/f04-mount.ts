import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';
import { type FieldScorer, r38FieldScorer } from '../../../../../core/prod-batch-1/f04_r38';
import {
  type Batch1PrismaClientLike,
  createBatch1PrismaRepositories,
} from '../../../../../core/prod-batch-1/prisma_repositories';
import { bindEnvelope } from '../../../../../core/prod-foundation/envelope-binding';
import { tenantFeatureGuard } from '../../../../../core/prod-foundation/feature-access';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard } from '../prod-auth-guard';
import { createF04EmbeddedSdkRoute } from './f04-embedded-sdk';

export const createIsolatedF04App = (deps: {
  authGuard: ProdAuthGuard;
  enforceEnvelope?: boolean;
  prismaClient: Batch1PrismaClientLike;
  scorer?: FieldScorer;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch1PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF04EmbeddedSdkRoute({
      authGuard: deps.authGuard,
      repository: deps.enforceEnvelope
        ? bindEnvelope(app, 'R33-F04', deps.authGuard, repositories.f04)
        : repositories.f04,
      scorer: deps.scorer,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

export const createLiveF04Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = tenantFeatureGuard(createLiveDocumensoAuthGuard(envSource), 'R33-F04', envSource);
  const prismaClient = prisma as unknown as Batch1PrismaClientLike;

  return createIsolatedF04App({
    authGuard,
    prismaClient,
    enforceEnvelope: true,
    scorer: r38FieldScorer(envSource),
    getSigningSecret: () => envSource.DOCUMENSO_EMBED_SIGNING_KEY ?? '',
  });
};
