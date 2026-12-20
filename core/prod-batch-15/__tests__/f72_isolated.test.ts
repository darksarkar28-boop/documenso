import { describe, expect, it } from 'vitest';

import { createF72SealHankoWitnessRoute } from '../../../apps/remix/server/api/prod-batch-15/f72-digital-seals-hanko-witness';
import { createProdAuthGuard, hashApiTokenSha512 } from '../../prod-foundation/prod_auth_guard';
import { createBatch15PrismaRepositories } from '../prisma_repositories';
import { createTestBatch15PrismaClient } from './prisma_test_harness';

const TEST_SECRET = 'isolated-f72-prod-signing-secret-32-chars-min';
const TENANT_A_API_KEY = 'api_tenant_a_f72_isolated_123456';
const TENANT_B_API_KEY = 'api_tenant_b_f72_isolated_654321';

const createTestAuthGuard = () => {
  const tokenMap = new Map([
    [
      hashApiTokenSha512(TENANT_A_API_KEY),
      {
        id: 1,
        token: hashApiTokenSha512(TENANT_A_API_KEY),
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
      hashApiTokenSha512(TENANT_B_API_KEY),
      {
        id: 2,
        token: hashApiTokenSha512(TENANT_B_API_KEY),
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
  const { prismaClient } = createTestBatch15PrismaClient();
  const repositories = createBatch15PrismaRepositories(prismaClient);
  return createF72SealHankoWitnessRoute({
    authGuard: createTestAuthGuard(),
    repository: repositories.f72,
    getSigningSecret: () => TEST_SECRET,
  });
};

describe('R33-F72 isolated branch verification', () => {
  it('rejects unauthenticated requests on both dedicated and roadmap alias paths', async () => {
    const app = createIsolatedRouteApp();
    const resBase = await app.request('/documenso/digital-seals-hanko-witness', { method: 'GET' });
    const resAlias = await app.request('/documenso/digital-seals-hanko-witness-blocks', { method: 'GET' });
    expect(resBase.status).toBe(401);
    expect(resAlias.status).toBe(401);
  });

  it('enforces auth-scoped listing, Idempotency-Key guard, Zod validation, and 404 isolation', async () => {
    const app = createIsolatedRouteApp();
    const authA = { 'x-api-key': TENANT_A_API_KEY, 'content-type': 'application/json' };

    const listBase = await app.request('/documenso/digital-seals-hanko-witness', { method: 'GET', headers: authA });
    const listAlias = await app.request('/documenso/digital-seals-hanko-witness-blocks', {
      method: 'GET',
      headers: authA,
    });
    expect(listBase.status).toBe(200);
    expect(listAlias.status).toBe(200);

    const missingIdem = await app.request('/documenso/digital-seals-hanko-witness', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({}),
    });
    expect(missingIdem.status).toBe(400);

    const invalidBody = await app.request('/documenso/digital-seals-hanko-witness', {
      method: 'POST',
      headers: { ...authA, 'idempotency-key': 'idem-f72-invalid-0001' },
      body: JSON.stringify({}),
    });
    expect(invalidBody.status).toBe(400);

    const missingRec = await app.request('/documenso/digital-seals-hanko-witness/nonexistent-record-id', {
      method: 'GET',
      headers: authA,
    });
    expect(missingRec.status).toBe(404);
  });
});
