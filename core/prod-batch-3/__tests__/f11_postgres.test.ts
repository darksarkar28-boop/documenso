import { randomBytes, randomUUID } from 'node:crypto';
import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { createLiveDocumensoAuthGuard } from '../../../apps/remix/server/api/prod-auth-guard';
import { createLiveF11Route } from '../../../apps/remix/server/api/prod-batch-3/f11-mount';
import { verifyStudioFeature } from '../../prod-foundation/feature-contract';
import { signProdBearerToken } from '../../prod-foundation/prod_auth_guard';
import { postgresTenantPolicy, protectProductionMutations } from '../../prod-foundation/tenant-policy';

verifyStudioFeature('R33-F11', createLiveF11Route, (tenants) =>
  prisma.documensoTelemetrySloWindowsF11.deleteMany({ where: { tenant_id: { in: tenants } } }),
);

it('protects metrics and health on both tenant routes and keeps submitted measurements out of the live counters', async () => {
  const [tenantId, other] = [randomUUID(), randomUUID()];
  const secret = randomBytes(48).toString('hex');
  const env = {
    DOCUMENSO_PROD_FEATURES: 'R33-F11',
    DOCUMENSO_PROD_TENANTS_R33_F11: [tenantId, other].join(','),
    DOCUMENSO_PROD_SIGNING_SECRET: secret,
    DOCUMENSO_DISABLE_TELEMETRY: 'true',
  };
  const app = new Hono();
  app.use(
    '/api/v2/documenso/*',
    protectProductionMutations(createLiveDocumensoAuthGuard(env), postgresTenantPolicy(prisma)),
  );
  app.route('/api/v2', createLiveF11Route(env));
  const headers = (tenant: string, role: 'viewer' | 'admin' = 'admin') => ({
    authorization:
      'Bearer ' +
      signProdBearerToken(
        {
          tenantId: tenant,
          actorId: '37',
          roles: [role],
          email: 'agent@example.org',
          exp: Math.floor(Date.now() / 1000) + 120,
        },
        secret,
      ),
    'x-tenant-id': tenant,
  });
  const path = '/api/v2/documenso/telemetry-slo';
  try {
    for (const root of [path, '/api/v2/documenso/r07-telemetry-error-usage-metering-hook']) {
      for (const suffix of ['/metrics', '/service-health']) {
        expect((await app.request(root + suffix)).status).toBe(401);
        expect((await app.request(root + suffix, { headers: headers(tenantId, 'viewer') })).status).toBe(403);
        expect(
          (await app.request(root + suffix, { headers: { ...headers(tenantId), 'x-tenant-id': other } })).status,
        ).toBe(403);
      }
    }
    const res = await app.request(path, {
      method: 'POST',
      headers: { ...headers(tenantId), 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify({
        serviceName: 'api',
        windowMinutes: 5,
        traces: [{ traceId: 'private', statusCode: 503, latencyMs: 1000, costUsd: 4, baselineCostUsd: 1 }],
      }),
    });
    expect(res.status).toBe(201);
    for (const tenant of [tenantId, other]) {
      const metrics = await app.request(path + '/metrics', { headers: headers(tenant) });
      expect(metrics.status).toBe(200);
      expect(metrics.headers.get('cache-control')).toContain('no-store');
      const body = await metrics.text();
      expect(body).not.toContain('private');
      for (const key of ['requests', 'errors', 'breaches']) {
        expect(body).toContain('documenso_window_' + key + ' ' + (tenant === tenantId ? 1 : 0) + '\n');
      }
      const health = await app.request(path + '/service-health', { headers: headers(tenant) });
      expect(health.status).toBe(200);
      expect(health.headers.get('cache-control')).toContain('no-store');
      expect(await health.json()).toMatchObject({ errors: 0, exporter: 'disabled' });
    }
  } finally {
    await prisma.$executeRaw`DELETE FROM documenso_prod_tenant_limits WHERE tenant_id IN (${tenantId}, ${other})`;
    await prisma.documensoProdUsageLedger.deleteMany({ where: { tenant_id: { in: [tenantId, other] } } });
    await prisma.documensoTelemetrySloWindowsF11.deleteMany({ where: { tenant_id: { in: [tenantId, other] } } });
  }
});
