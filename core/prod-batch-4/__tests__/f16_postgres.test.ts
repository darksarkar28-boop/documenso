import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { createLiveDocumensoAuthGuard } from '../../../apps/remix/server/api/prod-auth-guard';
import { createLiveF16Route, sdkGrantBucket } from '../../../apps/remix/server/api/prod-batch-4/f16-mount';
import { verifyStudioFeature } from '../../prod-foundation/feature-contract';
import { signProdBearerToken } from '../../prod-foundation/prod_auth_guard';
import { postgresTenantPolicy, protectProductionMutations } from '../../prod-foundation/tenant-policy';
import { SDK_SCHEMA_SHA256, SDK_VERSION } from '../f16_contract';

verifyStudioFeature(
  'R33-F16',
  createLiveF16Route,
  (tenants) => prisma.documensoApiKeyGrantsF16.deleteMany({ where: { tenant_id: { in: tenants } } }),
  {},
  async ({ app, path, tenant, created, replay, id }) => {
    const key = String(created.issuedKey);
    expect(key).toMatch(/^sdk_[A-Za-z0-9_-]{43}$/);
    expect(replay).not.toHaveProperty('issuedKey');
    const stored = await prisma.documensoApiKeyGrantsF16.findFirstOrThrow({ where: { id, tenant_id: tenant } });
    expect(JSON.stringify(stored)).not.toContain(key);
    const access = (value: string, org: string) =>
      app.request(`${path}/${id}/contract`, { headers: { authorization: `Bearer ${value}`, 'x-tenant-id': org } });
    expect((await access(key, tenant)).status).toBe(200);
    expect((await access(key, 'unrelated')).status).toBe(401);
    expect((await access(`${key}a`, tenant)).status).toBe(401);
    const bucket = sdkGrantBucket(tenant, id);
    try {
      const burst = await Promise.all(
        Array.from({ length: 12 }, (_, index) =>
          index % 2
            ? access(key, tenant)
            : app.request(`/api/v2/documenso/sdk-api-grants/${id}/contract`, {
                headers: { authorization: `Bearer ${key}`, 'x-tenant-id': tenant },
              }),
        ),
      );
      expect(burst.filter((response) => response.status === 200)).toHaveLength(9);
      expect(
        burst.filter((response) => response.status === 429 && response.headers.get('Retry-After') === '60'),
      ).toHaveLength(3);
      await prisma.$executeRaw`UPDATE documenso_prod_tenant_limits SET refilled_at=clock_timestamp()-interval '61 seconds' WHERE tenant_id=${bucket}`;
      const renewed = await access(key, tenant);
      expect(renewed.status).toBe(200);
      expect(renewed.headers.get('RateLimit-Remaining')).toBe('9');
    } finally {
      await prisma.$executeRaw`DELETE FROM documenso_prod_tenant_limits WHERE tenant_id=${bucket}`;
    }
    return async () => {
      expect((await access(key, tenant)).status).toBe(401);
    };
  },
);

it('binds the checked-in contract, rotates atomically and permanently revokes both keys', async () => {
  const source = readFileSync(new URL('../../../sdk/v1/openapi.json', import.meta.url));
  expect(createHash('sha256').update(source).digest('hex')).toBe(SDK_SCHEMA_SHA256);
  expect(JSON.parse(source.toString()).info.version).toBe(SDK_VERSION);
  const tenant = randomUUID();
  const secret = randomBytes(48).toString('hex');
  const env = {
    DOCUMENSO_PROD_SIGNING_SECRET: secret,
    DOCUMENSO_PROD_FEATURES: 'R33-F16',
    DOCUMENSO_PROD_TENANTS_R33_F16: tenant,
  };
  const app = new Hono();
  app.use(
    '/api/v2/documenso/*',
    protectProductionMutations(createLiveDocumensoAuthGuard(env), postgresTenantPolicy(prisma, 60, 0.01)),
  );
  app.route('/api/v2', createLiveF16Route(env));
  const token = signProdBearerToken(
    {
      tenantId: tenant,
      roles: ['admin'],
      email: 'admin@example.org',
      actorId: '37',
      exp: Math.floor(Date.now() / 1000) + 300,
    },
    secret,
  );
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'x-tenant-id': tenant };
  const path = '/api/v2/documenso/sdk-api-grants';
  const create = (extra: Record<string, unknown>) =>
    app.request(path, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ grantName: 'rotation', sdkLanguage: 'go', scopes: ['contract:read'], ...extra }),
    });
  let bucket = '';
  try {
    for (const extra of [{ apiVersion: 'future' }, { openApiSchemaSha256: 'a'.repeat(64) }, { scopes: ['admin'] }]) {
      expect((await create(extra)).status).toBe(400);
    }
    const response = await create({});
    expect(response.status).toBe(201);
    const {
      record: { id },
      issuedKey: first,
    } = await response.json();
    bucket = sdkGrantBucket(tenant, id);
    const access = (key: string) =>
      app.request(path + '/' + id + '/contract', {
        headers: { authorization: 'Bearer ' + key, 'x-tenant-id': tenant },
      });
    const change = (expectedVersion: number, status: string) =>
      app.request(path + '/' + id, { method: 'PATCH', headers, body: JSON.stringify({ expectedVersion, status }) });
    const contract = await access(first);
    expect(contract.status).toBe(200);
    expect(await contract.json()).toEqual({
      apiVersion: SDK_VERSION,
      openApiSchemaSha256: SDK_SCHEMA_SHA256,
      contractFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    const update = await change(1, 'ROTATING');
    expect(update.status).toBe(200);
    const { record, issuedKey: replacement } = await update.json();
    expect(record.status).toBe('ACTIVE');
    expect((await access(first)).status).toBe(401);
    expect((await access(replacement)).status).toBe(200);
    const stale = await change(1, 'ROTATING');
    expect(stale.status).toBe(409);
    expect(await stale.json()).not.toHaveProperty('issuedKey');
    expect((await change(2, 'SUSPENDED')).status).toBe(200);
    expect((await access(replacement)).status).toBe(401);
    expect((await change(3, 'ROTATING')).status).toBe(409);
    expect((await change(3, 'ACTIVE')).status).toBe(200);
    expect((await access(replacement)).status).toBe(200);
    expect((await change(4, 'REVOKED')).status).toBe(200);
    expect((await change(5, 'ACTIVE')).status).toBe(409);
    expect((await change(5, 'ROTATING')).status).toBe(409);
    for (const key of [first, replacement]) {
      expect((await access(key)).status).toBe(401);
    }
  } finally {
    await prisma.documensoApiKeyGrantsF16.deleteMany({ where: { tenant_id: tenant } });
    await prisma.documensoProdUsageLedger.deleteMany({ where: { tenant_id: tenant } });
    await prisma.$executeRaw`DELETE FROM documenso_prod_tenant_limits WHERE tenant_id IN (${tenant}, ${bucket})`;
  }
});
