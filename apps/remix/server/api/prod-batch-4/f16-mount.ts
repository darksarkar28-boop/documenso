import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';
import {
  type Batch4PrismaClientLike,
  createBatch4PrismaRepositories,
} from '../../../../../core/prod-batch-4/prisma_repositories';
import { isFeatureEnabled, tenantFeatureGuard } from '../../../../../core/prod-foundation/feature-access';
import type { ProdAuthGuard } from '../../../../../core/prod-foundation/prod_auth_guard';
import { createLiveDocumensoAuthGuard, resolveValidatedSigningSecret } from '../prod-auth-guard';
import { createF16SdkApiGrantsRoute } from './f16-sdk-api-grants';

export const createIsolatedF16App = (deps: {
  authGuard: ProdAuthGuard;
  prismaClient: Batch4PrismaClientLike;
  isEnabled?: (tenant: string) => boolean;
  admitGrant?: (tenant: string, id: string, capacity: number) => Promise<number | null>;
  getSigningSecret: () => string;
}): Hono => {
  const repositories = createBatch4PrismaRepositories(deps.prismaClient);
  const app = new Hono();

  app.route(
    '/',
    createF16SdkApiGrantsRoute({
      authGuard: deps.authGuard,
      repository: repositories.f16,
      isEnabled: deps.isEnabled,
      admitGrant: deps.admitGrant,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

// A grant has one 60-second window across replicas, routes and key rotations.
// Use a namespaced bucket, separate from the organisation mutation budget.
export const sdkGrantBucket = (tenant: string, id: string) => `sdk-grant:${JSON.stringify([tenant, id])}`;
const admitGrant = async (tenant: string, id: string, capacity: number) => {
  const bucket = sdkGrantBucket(tenant, id);
  const rows = await prisma.$queryRaw<{ tokens: number }[]>`
    INSERT INTO documenso_prod_tenant_limits AS quota(tenant_id,tokens,refilled_at)
    VALUES (${bucket},${capacity - 1}, statement_timestamp())
    ON CONFLICT (tenant_id) DO UPDATE
    SET tokens=CASE WHEN quota.refilled_at <= statement_timestamp()-interval '60 seconds'
                    THEN excluded.tokens ELSE quota.tokens-1 END,
        refilled_at=CASE WHEN quota.refilled_at <= statement_timestamp()-interval '60 seconds'
                         THEN excluded.refilled_at ELSE quota.refilled_at END
    WHERE quota.tokens>=1 OR quota.refilled_at <= statement_timestamp()-interval '60 seconds'
    RETURNING tokens`;
  return rows[0]?.tokens ?? null;
};

export const createLiveF16Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = tenantFeatureGuard(createLiveDocumensoAuthGuard(envSource), 'R33-F16', envSource);
  const prismaClient = prisma as unknown as Batch4PrismaClientLike;

  return createIsolatedF16App({
    authGuard,
    prismaClient,
    admitGrant,
    isEnabled: (tenant) => isFeatureEnabled(envSource, 'R33-F16', tenant),
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
