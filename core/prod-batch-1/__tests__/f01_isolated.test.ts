import { describe, expect, it } from 'vitest';

import { createF01QesAadhaarRoute } from '../../../apps/remix/server/api/prod-batch-1/f01-qes-aadhaar';
import { createProdAuthGuard, hashApiTokenSha512 } from '../../prod-foundation/prod_auth_guard';
import { createBatch1PrismaRepositories } from '../prisma_repositories';
import { createTestBatch1PrismaClient } from './prisma_test_harness';

const TEST_SECRET = 'isolated-f01-prod-signing-secret-32-chars-min';
const TENANT_A_API_KEY = 'api_tenant_a_f01_isolated_123456';
const TENANT_B_API_KEY = 'api_tenant_b_f01_isolated_654321';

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
  const { prismaClient } = createTestBatch1PrismaClient();
  const repositories = createBatch1PrismaRepositories(prismaClient);
  return createF01QesAadhaarRoute({
    authGuard: createTestAuthGuard(),
    repository: repositories.f01,
    getSigningSecret: () => TEST_SECRET,
  });
};

describe('R33-F01 isolated branch verification', () => {
  it('rejects unauthenticated requests on both dedicated and roadmap alias paths', async () => {
    const app = createIsolatedRouteApp();
    const resBase = await app.request('/documenso/qes-aadhaar', { method: 'GET' });
    const resAlias = await app.request('/documenso/multi-provider-eidas-qes-aadhaar-esign', { method: 'GET' });
    expect(resBase.status).toBe(401);
    expect(resAlias.status).toBe(401);
  });

  it('enforces auth-scoped listing, Idempotency-Key guard, Zod validation, and 404 isolation', async () => {
    const app = createIsolatedRouteApp();
    const authA = { 'x-api-key': TENANT_A_API_KEY, 'content-type': 'application/json' };

    const listBase = await app.request('/documenso/qes-aadhaar', { method: 'GET', headers: authA });
    const listAlias = await app.request('/documenso/multi-provider-eidas-qes-aadhaar-esign', {
      method: 'GET',
      headers: authA,
    });
    expect(listBase.status).toBe(200);
    expect(listAlias.status).toBe(200);

    const missingIdem = await app.request('/documenso/qes-aadhaar', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({}),
    });
    expect(missingIdem.status).toBe(400);

    const invalidBody = await app.request('/documenso/qes-aadhaar', {
      method: 'POST',
      headers: { ...authA, 'idempotency-key': 'idem-f01-invalid-0001' },
      body: JSON.stringify({}),
    });
    expect(invalidBody.status).toBe(400);

    const missingRec = await app.request('/documenso/qes-aadhaar/nonexistent-record-id', {
      method: 'GET',
      headers: authA,
    });
    expect(missingRec.status).toBe(404);
  });
  it('enforces full CRUD, idempotency replay, tenant isolation, optimistic locking, soft delete, and alias parity', async () => {
    const app = createIsolatedRouteApp();
    const authA = { 'x-api-key': TENANT_A_API_KEY, 'content-type': 'application/json' };
    const authB = { 'x-api-key': TENANT_B_API_KEY, 'content-type': 'application/json' };
    const payload = {
      documentId: 'doc_qes_001',
      signerEmail: 'signer@example.com',
      assuranceLevel: 'QES',
      providerProfile: 'hybrid_eu_in',
      documentSha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      workflowSteps: [
        { id: 'step_eu_qes', provider: 'eidas_qes_csc', jurisdiction: 'EU', dependsOn: [] },
        { id: 'step_in_aadhaar', provider: 'aadhaar_esign_esp', jurisdiction: 'IN', dependsOn: ['step_eu_qes'] },
      ],
    };
    const patchPayload = { status: 'SIGNED', checkpointNote: 'Verified QES + Aadhaar eSign completion' };

    const unwrapRecord = (body: Record<string, unknown>): { id: string; version: number } => {
      return (body.record ?? body.data ?? body) as { id: string; version: number };
    };

    const createRes = await app.request('/documenso/qes-aadhaar', {
      method: 'POST',
      headers: { ...authA, 'idempotency-key': 'idem-f01-create-0001' },
      body: JSON.stringify(payload),
    });
    expect(createRes.status).toBe(201);
    const created = unwrapRecord((await createRes.json()) as Record<string, unknown>);
    expect(created.id).toBeTruthy();
    expect(created.version).toBe(1);

    const replayRes = await app.request('/documenso/qes-aadhaar', {
      method: 'POST',
      headers: { ...authA, 'idempotency-key': 'idem-f01-create-0001' },
      body: JSON.stringify(payload),
    });
    expect(replayRes.status).toBe(200);
    const replayed = unwrapRecord((await replayRes.json()) as Record<string, unknown>);
    expect(replayed.id).toBe(created.id);

    const crossTenantRes = await app.request(`/documenso/qes-aadhaar/${created.id}`, {
      method: 'GET',
      headers: authB,
    });
    expect(crossTenantRes.status).toBe(404);

    const aliasGetRes = await app.request(`/documenso/multi-provider-eidas-qes-aadhaar-esign/${created.id}`, {
      method: 'GET',
      headers: authA,
    });
    expect(aliasGetRes.status).toBe(200);

    const patchRes = await app.request(`/documenso/qes-aadhaar/${created.id}`, {
      method: 'PATCH',
      headers: authA,
      body: JSON.stringify({ ...patchPayload, expectedVersion: 1 }),
    });
    expect(patchRes.status).toBe(200);
    const patched = unwrapRecord((await patchRes.json()) as Record<string, unknown>);
    expect(patched.version).toBe(2);

    const stalePatchRes = await app.request(`/documenso/qes-aadhaar/${created.id}`, {
      method: 'PATCH',
      headers: authA,
      body: JSON.stringify({ ...patchPayload, expectedVersion: 1 }),
    });
    expect(stalePatchRes.status).toBe(409);

    const deleteRes = await app.request(`/documenso/qes-aadhaar/${created.id}`, {
      method: 'DELETE',
      headers: authA,
    });
    expect(deleteRes.status).toBe(200);

    const afterDeleteRes = await app.request(`/documenso/qes-aadhaar/${created.id}`, {
      method: 'GET',
      headers: authA,
    });
    expect(afterDeleteRes.status).toBe(404);
  });
});
