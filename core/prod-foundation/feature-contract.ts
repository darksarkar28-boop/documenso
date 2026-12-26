import { randomBytes, randomUUID } from 'node:crypto';
import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';
import { afterAll, describe, expect, it } from 'vitest';
import { features, type StudioFeature } from '../../apps/remix/app/components/prod-studio/features';
import { createLiveDocumensoAuthGuard } from '../../apps/remix/server/api/prod-auth-guard';
import { signProdBearerToken } from './prod_auth_guard';
import { postgresTenantPolicy, protectProductionMutations } from './tenant-policy';

export const verifyStudioFeature = (
  featureId: StudioFeature['id'],
  mount: (env: Record<string, string | undefined>) => Hono,
  clearRecords: (tenants: string[]) => Promise<unknown>,
  configuration: Record<string, string> = {},
  checkIssuance?: (context: {
    app: Hono;
    path: string;
    tenant: string;
    headers: Record<string, string>;
    created: Record<string, unknown>;
    replay: Record<string, unknown>;
    id: string;
  }) => Promise<() => Promise<void>>,
) => {
  const feature = features.find((item) => item.id === featureId);
  if (!feature) {
    throw new Error(`No Studio definition for ${featureId}`);
  }
  const { apiPath, aliasPath } = feature;
  const tenant = randomUUID();
  const other = randomUUID();
  const secret = randomBytes(48).toString('hex');
  const access = (tenantId: string, role: 'member' | 'admin' = 'admin', ttl = 300) => {
    const token = signProdBearerToken(
      { tenantId, roles: [role], email: 'admin@example.org', actorId: '37', exp: Math.floor(Date.now() / 1000) + ttl },
      secret,
    );
    return { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-tenant-id': tenantId };
  };
  const appFor = (tenants: string, enabled: string = featureId) => {
    const env = {
      ...configuration,
      DOCUMENSO_PROD_SIGNING_SECRET: secret,
      DOCUMENSO_PROD_FEATURES: enabled,
      [`DOCUMENSO_PROD_TENANTS_${featureId.replace('-', '_')}`]: tenants,
    };
    const app = new Hono();
    app.use(
      '/api/v2/documenso/*',
      protectProductionMutations(createLiveDocumensoAuthGuard(env), postgresTenantPolicy(prisma, 60, 0.01)),
    );
    app.route('/api/v2', mount(env));
    return app;
  };
  const app = appFor([tenant, other].join(','));
  const headers = access(tenant);
  const payload =
    typeof feature.defaultCreatePayload === 'function'
      ? feature.defaultCreatePayload(tenant)
      : feature.defaultCreatePayload;
  const body = JSON.stringify(payload);

  describe(`${featureId} PostgreSQL and Studio contract`, () => {
    afterAll(async () => {
      const tenants = [tenant, other];
      await clearRecords(tenants);
      await prisma.documensoProdUsageLedger.deleteMany({ where: { tenant_id: { in: tenants } } });
      await prisma.$executeRaw`DELETE FROM documenso_prod_tenant_limits WHERE tenant_id IN (${tenant}, ${other})`;
    });

    it('denies disabled tenants, expired or insufficient credentials and forged scope on both paths', async () => {
      for (const path of [apiPath, aliasPath]) {
        expect((await appFor(other).request(path, { headers })).status).toBe(403);
        expect((await appFor(tenant, '').request(path, { headers })).status).toBe(403);
        expect((await app.request(path, { headers: access(tenant, 'admin', -10) })).status).toBe(401);
        expect((await app.request(path, { headers: access(tenant, 'member') })).status).toBe(403);
        expect((await app.request(path, { headers: { ...headers, 'x-tenant-id': other } })).status).toBe(403);
      }
    });

    it('bills one concurrent create, isolates both aliases and preserves the ledger after versioned deletion', async () => {
      const key = randomUUID();
      const create = { method: 'POST', headers: { ...headers, 'idempotency-key': key }, body };
      const attempts = await Promise.all([apiPath, aliasPath].map((path) => app.request(path, create)));
      expect(attempts.map((r) => r.status).sort()).toEqual([200, 201]);
      const [first, second] = await Promise.all(attempts.map((r) => r.json()));
      const id = first.record.id;
      expect(second.record.id).toBe(id);
      const [created, replay] = attempts[0].status === 201 ? [first, second] : [second, first];
      const checkRotation = await checkIssuance?.({ app, path: aliasPath, tenant, headers, created, replay, id });
      const url = `${aliasPath}/${id}`;
      expect((await app.request(url, { headers: access(other) })).status).toBe(404);
      expect((await app.request(url, { headers })).status).toBe(200);
      const change = {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ ...feature.defaultUpdatePatch, expectedVersion: 1 }),
      };
      expect((await app.request(url, { ...change, headers: access(other) })).status).toBe(404);
      expect((await app.request(url, change)).status).toBe(200);
      await checkRotation?.();
      expect((await app.request(url, change)).status).toBe(409);
      const remove = (version?: number) =>
        app.request(`${apiPath}/${id}`, {
          method: 'DELETE',
          headers: version ? { ...headers, 'if-match': `"${version}"` } : headers,
        });
      expect((await remove()).status).toBe(428);
      expect((await remove(1)).status).toBe(409);
      expect((await remove(2)).status).toBe(200);
      expect((await app.request(url, { headers })).status).toBe(404);
      const entries = await prisma.documensoProdUsageLedger.findMany({
        where: { tenant_id: tenant, feature_code: featureId },
      });
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ idempotency_key: key, resource_id: id, actor_id: '37' });
    });
    it('propagates quota and circuit errors without sending a second mutation to the service', async () => {
      const policy = postgresTenantPolicy(prisma);
      await policy.admit(other);
      await prisma.$executeRaw`UPDATE documenso_prod_tenant_limits SET tokens=0,refilled_at=clock_timestamp() WHERE tenant_id=${other}`;
      const request = { method: 'POST', headers: { ...access(other), 'idempotency-key': randomUUID() }, body };
      expect((await app.request(apiPath, request)).status).toBe(429);
      for (let count = 0; count < 5; count++) {
        await policy.recordFailure(other);
      }
      expect((await app.request(aliasPath, request)).status).toBe(503);
    });
  });
};
