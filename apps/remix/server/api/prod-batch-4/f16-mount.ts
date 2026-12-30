import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';
import { sha256Hex } from '../../../../../core/prod-batch-1/shared_primitives';
import { SDK_SCHEMA_SHA256, SDK_VERSION } from '../../../../../core/prod-batch-4/f16_contract';
import {
  computeFrozenContractFingerprint,
  type DiscoveryGrant,
} from '../../../../../core/prod-batch-4/f16_sdk_api_grants';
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
  discover?: typeof discover;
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
      discover: deps.discover,
      admitGrant: deps.admitGrant,
      getSigningSecret: deps.getSigningSecret,
    }),
  );

  return app;
};

// A grant has one 60-second window across replicas, routes and key rotations.
// Use a namespaced bucket, separate from the organisation mutation budget.
export const sdkGrantBucket = (tenant: string, id: string) => `sdk-grant:${JSON.stringify([tenant, id])}`;
const fingerprint = computeFrozenContractFingerprint(SDK_VERSION, SDK_SCHEMA_SHA256, ['contract:read']);

// Keep the active grant locked through the debit. A concurrent rotation or
// revocation cannot slip between the permission check and the shared quota.
const discover = async (tenant: string, id: string, key: string) => {
  const bucket = sdkGrantBucket(tenant, id);
  const [row] = await prisma.$queryRaw<(DiscoveryGrant & { remaining: number | null })[]>`
    WITH live AS MATERIALIZED (
      SELECT id, status, deleted_at, payload_json AS p,
        CASE WHEN jsonb_typeof(payload_json->'rateLimitPerMin') = 'number'
              AND payload_json->>'rateLimitPerMin' ~ '^[0-9]{2,5}$'
          THEN (payload_json->>'rateLimitPerMin')::int END AS capacity
      FROM documenso_api_key_grants_f16
      WHERE tenant_id=${tenant} AND id=${id} AND deleted_at IS NULL AND status='ACTIVE'
        AND payload_json->'keyDigest'=to_jsonb(${sha256Hex(key)}::text)
        AND payload_json->'scopes'='["contract:read"]'::jsonb
        AND payload_json->'apiVersion'=to_jsonb(${SDK_VERSION}::text)
        AND payload_json->'openApiSchemaSha256'=to_jsonb(${SDK_SCHEMA_SHA256}::text)
        AND payload_json->'contractFingerprint'=to_jsonb(${fingerprint}::text)
        AND (payload_json->>'expiresAt')::timestamptz > statement_timestamp()
      FOR SHARE
    ), debit AS (
      INSERT INTO documenso_prod_tenant_limits AS quota(tenant_id,tokens,refilled_at)
      SELECT ${bucket},capacity-1,statement_timestamp() FROM live WHERE capacity BETWEEN 10 AND 10000
      ON CONFLICT (tenant_id) DO UPDATE
      SET tokens=CASE WHEN quota.refilled_at <= statement_timestamp()-interval '60 seconds'
                      THEN excluded.tokens ELSE quota.tokens-1 END,
          refilled_at=CASE WHEN quota.refilled_at <= statement_timestamp()-interval '60 seconds'
                           THEN excluded.refilled_at ELSE quota.refilled_at END
      WHERE quota.tokens>=1 OR quota.refilled_at <= statement_timestamp()-interval '60 seconds'
      RETURNING tokens
    )
    SELECT id, status, deleted_at, (SELECT tokens FROM debit) AS remaining,
      jsonb_build_object('apiVersion',p->'apiVersion','scopes',p->'scopes',
         'openApiSchemaSha256',p->'openApiSchemaSha256','contractFingerprint',p->'contractFingerprint',
         'keyDigest',p->'keyDigest','expiresAt',p->'expiresAt','rateLimitPerMin',capacity) AS payload_json
    FROM live`;
  return row ?? null;
};

export const createLiveF16Route = (envSource: Record<string, string | undefined> = process.env): Hono => {
  const authGuard = tenantFeatureGuard(createLiveDocumensoAuthGuard(envSource), 'R33-F16', envSource);
  const prismaClient = prisma as unknown as Batch4PrismaClientLike;

  return createIsolatedF16App({
    authGuard,
    prismaClient,
    discover,
    isEnabled: (tenant) => isFeatureEnabled(envSource, 'R33-F16', tenant),
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
