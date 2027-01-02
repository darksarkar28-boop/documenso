import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { createF01QesAadhaarRoute } from '../../../apps/remix/server/api/prod-batch-1/f01-qes-aadhaar';
import { createProdAuthGuard, hashApiTokenSha512 } from '../../prod-foundation/prod_auth_guard';
import { postgresTenantPolicy, protectProductionMutations } from '../../prod-foundation/tenant-policy';
import { compileQesWorkflowDag, type F01PayloadState, signingChallenge } from '../f01_qes_aadhaar';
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

const createIsolatedRouteApp = (trust: Record<string, string> = {}) => {
  const { prismaClient } = createTestBatch1PrismaClient();
  const repositories = createBatch1PrismaRepositories(prismaClient);
  const app = new Hono();
  const authGuard = createTestAuthGuard();
  app.use('/documenso/*', protectProductionMutations(authGuard, postgresTenantPolicy(prisma)));
  return app.route(
    '/',
    createF01QesAadhaarRoute({
      trust,
      authGuard,
      repository: repositories.f01,
      getSigningSecret: () => TEST_SECRET,
    }),
  );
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
    const key = randomUUID();
    const patchPayload = { status: 'CHALLENGE_REQUESTED', checkpointNote: 'Request approval' };

    const unwrapRecord = (body: Record<string, unknown>): { id: string; version: number } => {
      return (body.record ?? body.data ?? body) as { id: string; version: number };
    };

    const createRes = await app.request('/documenso/qes-aadhaar', {
      method: 'POST',
      headers: { ...authA, 'idempotency-key': key },
      body: JSON.stringify(payload),
    });
    expect(createRes.status).toBe(201);
    const created = unwrapRecord((await createRes.json()) as Record<string, unknown>);
    expect(created.id).toBeTruthy();
    expect(created.version).toBe(1);

    const replayRes = await app.request('/documenso/qes-aadhaar', {
      method: 'POST',
      headers: { ...authA, 'idempotency-key': key },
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

    const forged = await app.request(`/documenso/qes-aadhaar/${created.id}`, {
      method: 'PATCH',
      headers: authA,
      body: JSON.stringify({ status: 'SIGNED', expectedVersion: 1 }),
    });
    expect(forged.status).toBe(409);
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
      headers: { ...authA, 'if-match': '"2"' },
    });
    expect(deleteRes.status).toBe(200);

    const afterDeleteRes = await app.request(`/documenso/qes-aadhaar/${created.id}`, {
      method: 'GET',
      headers: authA,
    });
    expect(afterDeleteRes.status).toBe(404);
  });
});

it('requires a trusted proof from each provider over the same session and challenge', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const tenant = 'org_tenant_a';
  const trust = { DOCUMENSO_QES_TRUST: JSON.stringify({ [tenant]: { eidas_qes_csc: pem } }) };
  const app = createIsolatedRouteApp(trust);
  const path = '/documenso/qes-aadhaar';
  const headers = {
    'x-api-key': TENANT_A_API_KEY,
    'content-type': 'application/json',
    'idempotency-key': randomUUID(),
  };
  const workflowSteps = [{ id: 'sign', provider: 'eidas_qes_csc', jurisdiction: 'EU', dependsOn: [] }] as const;
  const payload = {
    documentId: randomUUID(),
    signerEmail: 'user@example.org',
    assuranceLevel: 'QES',
    providerProfile: 'eidas_qes_csc',
    documentSha256: 'a'.repeat(64),
    workflowSteps,
  };
  const post = (body: string) => app.request(path, { headers, method: 'POST', body });
  expect((await post('{')).status).toBe(400);
  expect(
    (await post(JSON.stringify({ ...payload, workflowSteps: [{ ...workflowSteps[0], dependsOn: ['sign'] }] }))).status,
  ).toBe(400);
  expect(compileQesWorkflowDag([{ ...workflowSteps[0], dependsOn: ['missing'] }]).ok).toBe(false);
  const created = await post(JSON.stringify(payload));
  expect(created.status).toBe(201);
  expect((await post(JSON.stringify({ ...payload, signerEmail: 'other@example.org' }))).status).toBe(409);
  const {
    record: { id },
  } = await created.json();
  const url = path + '/' + id;
  const patch = (input: unknown) => app.request(url, { headers, method: 'PATCH', body: JSON.stringify(input) });
  expect((await patch({})).status).toBe(400);
  expect((await app.request(url + '/events', { headers })).status).toBe(200);
  expect((await app.request(path + '/absent/events', { headers })).status).toBe(404);
  const next = await patch({ expectedVersion: 1, status: 'CHALLENGE_REQUESTED' });
  expect(next.status).toBe(200);
  const state: F01PayloadState = (await next.json()).record.payload_json;
  const tx = randomUUID();
  const signature = sign(null, signingChallenge(tenant, id, 2, state, tx, 'sign'), privateKey).toString('base64');
  const proof = {
    expectedVersion: 2,
    status: 'SIGNED',
    providerTransactionId: tx,
    proofs: [{ signature, stepId: 'sign' }],
  };
  expect((await patch({ ...proof, providerTransactionId: 'different' })).status).toBe(400);
  expect((await patch({ ...proof, proofs: [] })).status).toBe(400);
  expect(
    (await createIsolatedRouteApp().request(url, { method: 'PATCH', headers, body: JSON.stringify(proof) })).status,
  ).toBe(503);
  const done = await patch(proof);
  expect(done.status).toBe(200);
  expect((await done.json()).record.status).toBe('SIGNED');
  expect((await patch(proof)).status).toBe(409);
  expect((await app.request(url, { headers: { ...headers, 'if-match': '"3"' }, method: 'DELETE' })).status).toBe(200);
});
