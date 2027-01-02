import { deriveApiToken, generateApiToken } from '@documenso/lib/server-only/auth/hash';
import { describe, expect, it } from 'vitest';

import { createF17StoragePartitionsRoute } from '../../../apps/remix/server/api/prod-batch-4/f17-storage-partitions';
import { createProdAuthGuard } from '../../prod-foundation/prod_auth_guard';
import { createBatch4PrismaRepositories } from '../prisma_repositories';
import { createTestBatch4PrismaClient } from './prisma_test_harness';

const TEST_SECRET = 'isolated-f17-prod-signing-secret-32-chars-min';
const TENANT_A_API_KEY = generateApiToken();
const TENANT_B_API_KEY = generateApiToken();
const [digestA, digestB] = await Promise.all([deriveApiToken(TENANT_A_API_KEY), deriveApiToken(TENANT_B_API_KEY)]);

const createTestAuthGuard = () => {
  const tokenMap = new Map([
    [
      digestA,
      {
        id: 1,
        token: digestA,
        expires: null,
        teamId: 101,
        userId: 10,
        team: {
          id: 101,
          organisationId: 'org_tenant_a',
          organisation: {
            id: 'org_tenant_a',
            owner: { id: 10, email: 'owner-a@example.com', disabled: false },
          },
        },
        user: { id: 10, email: 'owner-a@example.com', disabled: false },
      },
    ],
    [
      digestB,
      {
        id: 2,
        token: digestB,
        expires: null,
        teamId: 202,
        userId: 20,
        team: {
          id: 202,
          organisationId: 'org_tenant_b',
          organisation: {
            id: 'org_tenant_b',
            owner: { id: 20, email: 'owner-b@example.com', disabled: false },
          },
        },
        user: { id: 20, email: 'owner-b@example.com', disabled: false },
      },
    ],
  ]);

  return createProdAuthGuard({
    findApiTokenByHash: (hashed) => Promise.resolve(tokenMap.get(hashed) ?? null),
    findSessionMembership: () => Promise.resolve(null),
    getSigningSecret: () => 'isolated-auth-guard-secret-32-chars-minimum',
  });
};

const createIsolatedRouteApp = () => {
  const { prismaClient } = createTestBatch4PrismaClient();
  const repositories = createBatch4PrismaRepositories(prismaClient);
  return createF17StoragePartitionsRoute({
    authGuard: createTestAuthGuard(),
    repository: repositories.f17,
    getSigningSecret: () => TEST_SECRET,
  });
};

describe('R33-F17 isolated branch verification', () => {
  it('rejects unauthenticated requests on both dedicated and roadmap alias paths', async () => {
    const app = createIsolatedRouteApp();
    const resBase = await app.request('/documenso/storage-partitions', { method: 'GET' });
    const resAlias = await app.request('/documenso/postgres-object-store-partitioning-backup', { method: 'GET' });
    expect(resBase.status).toBe(401);
    expect(resAlias.status).toBe(401);
  });

  it('enforces auth-scoped listing, Idempotency-Key guard, Zod validation, and 404 isolation', async () => {
    const app = createIsolatedRouteApp();
    const authA = { 'x-api-key': TENANT_A_API_KEY, 'content-type': 'application/json' };

    const listBase = await app.request('/documenso/storage-partitions', { method: 'GET', headers: authA });
    const listAlias = await app.request('/documenso/postgres-object-store-partitioning-backup', {
      method: 'GET',
      headers: authA,
    });
    expect(listBase.status).toBe(200);
    expect(listAlias.status).toBe(200);

    const missingIdem = await app.request('/documenso/storage-partitions', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({}),
    });
    expect(missingIdem.status).toBe(400);

    const invalidBody = await app.request('/documenso/storage-partitions', {
      method: 'POST',
      headers: { ...authA, 'idempotency-key': 'idem-f17-invalid-0001' },
      body: JSON.stringify({}),
    });
    expect(invalidBody.status).toBe(400);

    const missingRec = await app.request('/documenso/storage-partitions/nonexistent-record-id', {
      method: 'GET',
      headers: authA,
    });
    expect(missingRec.status).toBe(404);
  });
});
