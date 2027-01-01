import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { prisma } from '@documenso/prisma';
import { type ServiceError, status } from '@grpc/grpc-js';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { createLiveDocumensoAuthGuard } from '../../../apps/remix/server/api/prod-auth-guard';
import { createLiveF16Route, sdkGrantBucket } from '../../../apps/remix/server/api/prod-batch-4/f16-mount';
import { verifyStudioFeature } from '../../prod-foundation/feature-contract';
import { signProdBearerToken } from '../../prod-foundation/prod_auth_guard';
import { postgresTenantPolicy, protectProductionMutations } from '../../prod-foundation/tenant-policy';
import { SDK_SCHEMA_SHA256, SDK_VERSION } from '../f16_contract';
import { discoveryClient } from './discovery-client';

function expectPublicFields(value: unknown) {
  // Check names only so a regression never prints the credential or internal data.
  const serialized = JSON.stringify(value);
  for (const field of ['keyDigest', 'grantSignatureHex', 'request_hash', 'idempotency_key', 'auditChain']) {
    expect(serialized.includes('"' + field + '"'), field).toBe(false);
  }
}

verifyStudioFeature(
  'R33-F16',
  createLiveF16Route,
  (tenants) => prisma.documensoApiKeyGrantsF16.deleteMany({ where: { tenant_id: { in: tenants } } }),
  {},
  async ({ app, path, tenant, created, replay, id }) => {
    const key = String(created.issuedKey);
    expect(key).toMatch(/^sdk_[A-Za-z0-9_-]{43}$/);
    expect(replay).not.toHaveProperty('issuedKey');
    expectPublicFields(created);
    expectPublicFields(replay);
    const stored = await prisma.documensoApiKeyGrantsF16.findFirstOrThrow({ where: { id, tenant_id: tenant } });
    expect(JSON.stringify(stored)).not.toContain(key);
    const access = (value: string, org: string) =>
      app.request(`${path}/${id}/contract`, { headers: { authorization: `Bearer ${value}`, 'x-tenant-id': org } });
    expect((await access(key, tenant)).status).toBe(200);
    expect((await access(key, 'unrelated')).status).toBe(401);
    expect((await access(`${key}a`, tenant)).status).toBe(401);
    expect((await access('sdk_' + randomBytes(32).toString('base64url'), tenant)).status).toBe(401);
    const bucket = sdkGrantBucket(tenant, id);
    const rpc = await discoveryClient({
      DOCUMENSO_PROD_SIGNING_SECRET: randomBytes(48).toString('hex'),
      DOCUMENSO_PROD_FEATURES: 'R33-F16',
      DOCUMENSO_PROD_TENANTS_R33_F16: tenant,
    });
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
      const denied = rpc.get(id, tenant, [key]);
      await expect(denied).rejects.toMatchObject({ code: status.RESOURCE_EXHAUSTED });
      await denied.catch((error: ServiceError) => {
        expect(error.metadata.get('retry-after')).toEqual(['60']);
        expect(error.metadata.get('ratelimit-limit')).toEqual(['10']);
        expect(error.metadata.get('ratelimit-remaining')).toEqual(['0']);
      });
      await prisma.$executeRaw`UPDATE documenso_prod_tenant_limits SET refilled_at=clock_timestamp()-interval '61 seconds' WHERE tenant_id=${bucket}`;
      const renewed = await access(key, tenant);
      expect(renewed.status).toBe(200);
      expect(renewed.headers.get('RateLimit-Remaining')).toBe('9');
    } finally {
      rpc.close();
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
  const rpc = await discoveryClient(env);
  let bucket = '';
  try {
    for (const extra of [{ apiVersion: 'future' }, { openApiSchemaSha256: 'a'.repeat(64) }, { scopes: ['admin'] }]) {
      expect((await create(extra)).status).toBe(400);
    }
    const alias = '/api/v2/documenso/frozen-v1-0-openapi-grpc-typed-client-sdks';
    for (const base of [path, alias]) {
      for (const key of ['1234567', 'inner space', 'x'.repeat(257), 'invalidé']) {
        const denied = await app.request(base, {
          method: 'POST',
          headers: { ...headers, 'idempotency-key': key },
          body: JSON.stringify({ grantName: 'rotation', sdkLanguage: 'go', scopes: ['contract:read'] }),
        });
        expect(denied.status).toBe(400);
        expect(await denied.json()).toMatchObject({
          error: key.length < 8 ? 'MISSING_IDEMPOTENCY_KEY' : 'INVALID_IDEMPOTENCY_KEY',
        });
      }
    }
    expect(await (await app.request(path, { headers })).json()).toMatchObject({ items: [] });
    const response = await create({});
    expect(response.status).toBe(201);
    const {
      record: { id },
      issuedKey: first,
    } = await response.json();
    bucket = sdkGrantBucket(tenant, id);
    for (const base of [path, alias]) {
      for (const suffix of ['', '/' + id, '/' + id + '/events']) {
        const res = await app.request(base + suffix, { headers });
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toContain('no-store');
        if (suffix.endsWith('/events')) {
          expect((await res.text()).includes('grantSignatureHex')).toBe(false);
        } else {
          const result = await res.json();
          expectPublicFields(result);
          expect((result.record ?? result.items[0]).payload_json.grantName).toBe('rotation');
        }
      }
    }
    const access = (key: string) =>
      app.request(path + '/' + id + '/contract', {
        headers: { authorization: 'Bearer ' + key, 'x-tenant-id': tenant },
      });
    const change = (expectedVersion: number, status: string) =>
      app.request(path + '/' + id, { method: 'PATCH', headers, body: JSON.stringify({ expectedVersion, status }) });
    const contract = await access(first);
    expect(contract.status).toBe(200);
    const discovery = await contract.json();
    await expect(rpc.get(id, tenant, [first])).resolves.toEqual(discovery);
    await expect(rpc.get(id, 'unrelated', [first])).rejects.toMatchObject({ code: status.UNAUTHENTICATED });
    await expect(rpc.get(id, tenant, [])).rejects.toMatchObject({ code: status.UNAUTHENTICATED });
    await expect(rpc.get(id, tenant, [first, first])).rejects.toMatchObject({ code: status.UNAUTHENTICATED });
    await expect(rpc.get('../', tenant, [first])).rejects.toMatchObject({ code: status.INVALID_ARGUMENT });
    expect(discovery).toEqual({
      apiVersion: SDK_VERSION,
      openApiSchemaSha256: SDK_SCHEMA_SHA256,
      contractFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    const replaceValue = async (field: string, value: unknown) => {
      await prisma.$executeRaw`UPDATE documenso_api_key_grants_f16
        SET payload_json=jsonb_set(payload_json, ARRAY[${field}::text], ${JSON.stringify(value)}::jsonb)
        WHERE tenant_id=${tenant} AND id=${id}`;
    };
    const saved = await prisma.documensoApiKeyGrantsF16.findFirstOrThrow({
      where: {
        tenant_id: tenant,
        id,
      },
    });
    const original = saved.payload_json as Record<string, unknown>;
    const remaining = async () => {
      const [row] = await prisma.$queryRaw<
        { tokens: number }[]
      >`SELECT tokens FROM documenso_prod_tenant_limits WHERE tenant_id=${bucket}`;
      return row.tokens;
    };
    const previous = await remaining();
    for (const [field, value, expected] of [
      ['expiresAt', '2000-01-01T00:00:00.000Z', 401],
      ['scopes', ['contract:read', 'undeclared'], 401],
      ['contractFingerprint', 'unbound', 401],
      ['rateLimitPerMin', '1000', 503],
      ['rateLimitPerMin', 10001, 503],
    ] as const) {
      await replaceValue(field, value);
      expect((await access(first)).status).toBe(expected);
      expect(await remaining()).toBe(previous);
      await replaceValue(field, original[field]);
    }
    const update = await change(1, 'ROTATING');
    expect(update.status).toBe(200);
    const rotated = await update.json();
    expectPublicFields(rotated);
    const { record, issuedKey: replacement } = rotated;
    expect(record.status).toBe('ACTIVE');
    expect((await access(first)).status).toBe(401);
    expect((await access(replacement)).status).toBe(200);
    await expect(rpc.get(id, tenant, [first])).rejects.toMatchObject({ code: status.UNAUTHENTICATED });
    await expect(rpc.get(id, tenant, [replacement])).resolves.toEqual(discovery);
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
      await expect(rpc.get(id, tenant, [key])).rejects.toMatchObject({ code: status.UNAUTHENTICATED });
      expect((await access(key)).status).toBe(401);
    }
  } finally {
    rpc.close();
    await prisma.documensoApiKeyGrantsF16.deleteMany({ where: { tenant_id: tenant } });
    await prisma.documensoProdUsageLedger.deleteMany({ where: { tenant_id: tenant } });
    await prisma.$executeRaw`DELETE FROM documenso_prod_tenant_limits WHERE tenant_id IN (${tenant}, ${bucket})`;
  }
});
