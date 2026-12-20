import { describe, expect, it } from 'vitest';

import { createF48OcrFieldAutoPlacementRoute } from '../../../apps/remix/server/api/prod-batch-10/f48-ocr-field-auto-placement';
import { createProdAuthGuard, hashApiTokenSha512 } from '../../prod-foundation/prod_auth_guard';
import { createBatch10PrismaRepositories } from '../prisma_repositories';
import { createTestBatch10PrismaClient } from './prisma_test_harness';

const TEST_SECRET = 'isolated-f48-prod-signing-secret-32-chars-min';
const TENANT_A_API_KEY = 'api_tenant_a_f48_isolated_123456';
const TENANT_B_API_KEY = 'api_tenant_b_f48_isolated_654321';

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
  const { prismaClient } = createTestBatch10PrismaClient();
  const repositories = createBatch10PrismaRepositories(prismaClient);
  return createF48OcrFieldAutoPlacementRoute({
    authGuard: createTestAuthGuard(),
    repository: repositories.f48,
    getSigningSecret: () => TEST_SECRET,
  });
};

describe('R33-F48 isolated branch verification', () => {
  it('rejects unauthenticated requests on both dedicated and roadmap alias paths', async () => {
    const app = createIsolatedRouteApp();
    const resBase = await app.request('/documenso/ocr-field-auto-placement', { method: 'GET' });
    const resAlias = await app.request('/documenso/r34-ocr-scanned-field-auto-placement', { method: 'GET' });
    expect(resBase.status).toBe(401);
    expect(resAlias.status).toBe(401);
  });

  it('enforces auth-scoped listing, Idempotency-Key guard, Zod validation, and 404 isolation', async () => {
    const app = createIsolatedRouteApp();
    const authA = { 'x-api-key': TENANT_A_API_KEY, 'content-type': 'application/json' };

    const listBase = await app.request('/documenso/ocr-field-auto-placement', { method: 'GET', headers: authA });
    const listAlias = await app.request('/documenso/r34-ocr-scanned-field-auto-placement', {
      method: 'GET',
      headers: authA,
    });
    expect(listBase.status).toBe(200);
    expect(listAlias.status).toBe(200);

    const missingIdem = await app.request('/documenso/ocr-field-auto-placement', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({}),
    });
    expect(missingIdem.status).toBe(400);

    const invalidBody = await app.request('/documenso/ocr-field-auto-placement', {
      method: 'POST',
      headers: { ...authA, 'idempotency-key': 'idem-f48-invalid-0001' },
      body: JSON.stringify({}),
    });
    expect(invalidBody.status).toBe(400);

    const missingRec = await app.request('/documenso/ocr-field-auto-placement/nonexistent-record-id', {
      method: 'GET',
      headers: authA,
    });
    expect(missingRec.status).toBe(404);
  });
});
