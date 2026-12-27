import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';
import { createLiveF11Route } from '../../apps/remix/server/api/prod-batch-3/f11-mount';
import { signProdBearerToken } from '../../core/prod-foundation/prod_auth_guard';

const run = async () => {
  const db = new URL(process.env.NEXT_PRIVATE_DATABASE_URL ?? '');
  const local = new URL(process.env.DOCUMENSO_STUDIO_OTLP_ORIGIN ?? '');
  assert.ok(
    process.env.CI === 'true' &&
      process.argv[2] === '--disposable' &&
      ['localhost', '127.0.0.1'].includes(db.hostname) &&
      local.hostname === '127.0.0.1' &&
      local.protocol === 'http:' &&
      local.port,
  );
  const a = randomUUID();
  const b = randomUUID();
  const secret = randomBytes(48).toString('hex');
  const api = (origin: string, disabled = false) => {
    const app = new Hono();
    app.route(
      '/api/v2',
      createLiveF11Route({
        DOCUMENSO_PROD_FEATURES: 'R33-F11',
        DOCUMENSO_PROD_TENANTS_R33_F11: [a, b].join(','),
        DOCUMENSO_PROD_SIGNING_SECRET: secret,
        DOCUMENSO_STUDIO_OTLP_ORIGIN: origin,
        DOCUMENSO_DISABLE_TELEMETRY: disabled ? 'true' : 'false',
      }),
    );
    return app;
  };
  const path = '/api/v2/documenso/telemetry-slo';
  const alias = '/api/v2/documenso/r07-telemetry-error-usage-metering-hook';
  const auth = (tenantId: string) => {
    const token = signProdBearerToken(
      {
        tenantId,
        actorId: '37',
        roles: ['admin'],
        email: 'never-export-me@example.org',
        exp: Math.floor(Date.now() / 1000) + 120,
      },
      secret,
    );
    return { headers: { authorization: `Bearer ${token}`, 'x-tenant-id': tenantId } };
  };
  const health = async (app: Hono, tenant: string) => {
    const response = await app.request(`${alias}/service-health`, auth(tenant));
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control') ?? '', /no-store/);
    return response.json();
  };
  const test = async (app: Hono, expected: 'failed' | 'accepted' | 'disabled') => {
    assert.equal((await app.request(`${path}/service-health`)).status, 401);
    assert.equal((await app.request(`${path}/never-export-me?contact=never-export-me`, auth(a))).status, 404);
    let result = await health(app, a);
    assert.equal(result.samples, 1);
    assert.equal(result.clientErrors, 1);
    assert.equal((await health(app, b)).samples, 0);
    if (expected === 'disabled') {
      assert.equal(result.exporter, 'disabled');
      assert.equal(result.accepted + result.failed, 0);
    } else {
      for (let i = 0; i < 80 && !result[expected]; i++) {
        await sleep(50);
        result = await health(app, a);
      }
      assert.equal(result[expected], 1);
      assert.equal(result.exporter, expected === 'failed' ? 'degraded' : 'enabled');
    }
    assert.equal((await app.request(alias, auth(a))).status, 200);
    const next = await health(app, a);
    assert.equal(next.samples, 2);
    assert.ok(Number.isFinite(next.p99) && next.p99 >= next.p95);
  };
  await test(api(local.origin, true), 'disabled');
  await test(api('http://127.0.0.1:1'), 'failed');
  await test(api(local.origin), 'accepted');
  console.log('Tested OTLP acceptance, unavailable receiver, disabled export and cross-tenant metrics');
};
run()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
