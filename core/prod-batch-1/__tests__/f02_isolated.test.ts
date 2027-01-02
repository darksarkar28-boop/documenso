import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { createF02ByoHsmRoute } from '../../../apps/remix/server/api/prod-batch-1/f02-byo-hsm';
import { createProdAuthGuard, hashApiTokenSha512 } from '../../prod-foundation/prod_auth_guard';
import { postgresTenantPolicy, protectProductionMutations } from '../../prod-foundation/tenant-policy';
import { createBatch1PrismaRepositories } from '../prisma_repositories';
import { createTestBatch1PrismaClient } from './prisma_test_harness';

const TEST_SECRET = 'isolated-f02-prod-signing-secret-32-chars-min';
const TENANT_A_API_KEY = 'api_tenant_a_f02_isolated_123456';
const TENANT_B_API_KEY = 'api_tenant_b_f02_isolated_654321';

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
    createF02ByoHsmRoute({
      trust,
      authGuard,
      repository: repositories.f02,
      getSigningSecret: () => TEST_SECRET,
    }),
  );
};

describe('R33-F02 isolated branch verification', () => {
  it('rejects unauthenticated requests on both dedicated and roadmap alias paths', async () => {
    const app = createIsolatedRouteApp();
    const resBase = await app.request('/documenso/byo-hsm', { method: 'GET' });
    const resAlias = await app.request('/documenso/byo-hsm-rfc-3161-cryptographic-sealing', { method: 'GET' });
    expect(resBase.status).toBe(401);
    expect(resAlias.status).toBe(401);
  });

  it('enforces auth-scoped listing, Idempotency-Key guard, Zod validation, and 404 isolation', async () => {
    const app = createIsolatedRouteApp();
    const authA = { 'x-api-key': TENANT_A_API_KEY, 'content-type': 'application/json' };

    const listBase = await app.request('/documenso/byo-hsm', { method: 'GET', headers: authA });
    const listAlias = await app.request('/documenso/byo-hsm-rfc-3161-cryptographic-sealing', {
      method: 'GET',
      headers: authA,
    });
    expect(listBase.status).toBe(200);
    expect(listAlias.status).toBe(200);

    const missingIdem = await app.request('/documenso/byo-hsm', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({}),
    });
    expect(missingIdem.status).toBe(400);

    const invalidBody = await app.request('/documenso/byo-hsm', {
      method: 'POST',
      headers: { ...authA, 'idempotency-key': 'idem-f02-invalid-0001' },
      body: JSON.stringify({}),
    });
    expect(invalidBody.status).toBe(400);

    const missingRec = await app.request('/documenso/byo-hsm/nonexistent-record-id', {
      method: 'GET',
      headers: authA,
    });
    expect(missingRec.status).toBe(404);
  });
});

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeStreamingDocumentDigest } from '../f02_byo_hsm';

it('verifies an RFC 3161 response over a tenant-pinned signature and rejects altered evidence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-tsa-'));
  const openssl = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
  try {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const tenant = 'org_tenant_a';
    const trust = {
      DOCUMENSO_HSM_TRUST: JSON.stringify({ [tenant]: { pkcs11_onprem: { 'test-key': pem } } }),
      DOCUMENSO_TSA_CA_FILE: join(dir, 'ca.pem'),
    };
    const app = createIsolatedRouteApp(trust);
    const path = '/documenso/byo-hsm';
    const headers = {
      'x-api-key': TENANT_A_API_KEY,
      'content-type': 'application/json',
      'idempotency-key': randomUUID(),
    };
    const payload = {
      documentId: randomUUID(),
      hsmProvider: 'pkcs11_onprem',
      keyReference: 'test-key',
      documentChunks: ['part1', 'part2'],
    };
    const post = (body: string) => app.request(path, { headers, method: 'POST', body });
    expect((await post('{')).status).toBe(400);
    expect(() => computeStreamingDocumentDigest([])).toThrow(RangeError);
    const created = await post(JSON.stringify(payload));
    expect(created.status).toBe(201);
    expect((await post(JSON.stringify({ ...payload, documentChunks: ['different'] }))).status).toBe(409);
    const {
      record: { id, status },
    } = await created.json();
    expect(status).toBe('PREPARED');
    const url = path + '/' + id;
    const patch = (input: unknown) => app.request(url, { headers, method: 'PATCH', body: JSON.stringify(input) });
    expect((await patch({})).status).toBe(400);
    expect((await patch({ status: 'VERIFIED', expectedVersion: 1 })).status).toBe(409);
    expect((await app.request(url + '/events', { headers })).status).toBe(200);
    expect((await app.request(path + '/absent/events', { headers })).status).toBe(404);
    const next = await patch({ expectedVersion: 1, status: 'TIMESTAMP_REQUESTED' });
    expect(next.status).toBe(200);
    const digest = createHash('sha256').update('part1part2').digest('hex');
    const bytes = Buffer.from(
      JSON.stringify([
        'contracts.esign.envelope.v1',
        tenant,
        id,
        2,
        payload.documentId,
        payload.hsmProvider,
        payload.keyReference,
        'sha256',
        digest,
      ]),
    );
    const signature = sign(null, bytes, privateKey);
    const imprint = createHash('sha256').update(signature).digest('hex');
    openssl(
      'req',
      '-new',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:P-256',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=Test Root',
      '-keyout',
      'ca.key',
      '-out',
      'ca.pem',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
    );
    openssl(
      'req',
      '-new',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:P-256',
      '-nodes',
      '-subj',
      '/CN=Test TSA',
      '-keyout',
      'tsa.key',
      '-out',
      'tsa.csr',
    );
    writeFileSync(
      join(dir, 'ext'),
      'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=critical,timeStamping\n',
    );
    openssl(
      'x509',
      '-req',
      '-in',
      'tsa.csr',
      '-CA',
      'ca.pem',
      '-CAkey',
      'ca.key',
      '-CAcreateserial',
      '-extfile',
      'ext',
      '-out',
      'tsa.pem',
      '-days',
      '1',
    );
    writeFileSync(join(dir, 'serial'), '01\n');
    writeFileSync(
      join(dir, 'ts.cnf'),
      '[tsa]\ndefault_tsa=local\n[local]\nserial=serial\nsigner_cert=tsa.pem\ncerts=ca.pem\nsigner_key=tsa.key\nsigner_digest=sha256\ndefault_policy=1.2.3.4\ndigests=sha256\n',
    );
    openssl('ts', '-query', '-digest', imprint, '-sha256', '-cert', '-out', 'request');
    openssl('ts', '-reply', '-config', 'ts.cnf', '-queryfile', 'request', '-out', 'response');
    const proof = {
      expectedVersion: 2,
      status: 'VERIFIED',
      signature: signature.toString('base64'),
      timestamp: readFileSync(join(dir, 'response')).toString('base64'),
    };
    expect((await patch({ ...proof, timestamp: 'broken' })).status).toBe(400);
    expect((await patch({ ...proof, signature: 'altered' })).status).toBe(400);
    expect(
      (await createIsolatedRouteApp().request(url, { method: 'PATCH', headers, body: JSON.stringify(proof) })).status,
    ).toBe(503);
    const done = await patch(proof);
    expect(done.status).toBe(200);
    expect((await done.json()).record.status).toBe('VERIFIED');
    expect((await patch(proof)).status).toBe(409);
    expect((await app.request(url, { headers: { ...headers, 'if-match': '"3"' }, method: 'DELETE' })).status).toBe(200);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);
