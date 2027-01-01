import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';
import { createLiveDocumensoAuthGuard } from '../../apps/remix/server/api/prod-auth-guard';
import { signProdBearerToken } from '../../core/prod-foundation/prod_auth_guard';
import { postgresTenantPolicy, protectProductionMutations } from '../../core/prod-foundation/tenant-policy';

const secret = () => randomBytes(48).toString('hex');
const principal = (tenantId: string, signing: string) => {
  const token = signProdBearerToken(
    { tenantId, actorId: '37', roles: ['admin'], email: 'admin@example.org', exp: Math.floor(Date.now() / 1000) + 300 },
    signing,
  );
  return { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'x-tenant-id': tenantId };
};
const pct = (times: number[], q: number) => [...times].sort((a, b) => a - b)[Math.ceil(q * times.length) - 1];
const report = (name: string, times: number[]) =>
  console.log(
    name,
    times.length,
    'readings, P50',
    pct(times, 0.5).toFixed(3),
    'P95',
    pct(times, 0.95).toFixed(3),
    'P99',
    pct(times, 0.99).toFixed(3),
    'ms',
  );

import { createLiveF13Route } from '../../apps/remix/server/api/prod-batch-3/f13-mount';

async function verify() {
  const database = new URL(process.env.NEXT_PRIVATE_DATABASE_URL ?? '');
  if (
    process.env.CI !== 'true' ||
    !['localhost', '127.0.0.1'].includes(database.hostname) ||
    process.argv[2] !== '--disposable'
  ) {
    throw new Error('Requires a disposable loopback PostgreSQL database and --disposable in CI');
  }
  const times: number[] = [],
    wall: number[] = [];
  for (let i = 0; i < 4; i++) {
    const tenantId = randomUUID();
    const where = { tenant_id: tenantId };
    try {
      const route = {
        id: 'receipt',
        tenantId,
        workflowId: 'invoices',
        targetWebhookUrl: 'https://receiver.example/accepted',
      };
      const env = {
        DOCUMENSO_PROD_SIGNING_SECRET: secret(),
        DOCUMENSO_PROD_FEATURES: 'R33-F13',
        DOCUMENSO_PROD_TENANTS_R33_F13: tenantId,
        DOCUMENSO_WEBHOOK_ORIGINS: 'https://receiver.example',
        DOCUMENSO_CLOUDEVENT_QUEUE_SECRET: secret(),
        DOCUMENSO_CLOUDEVENT_ROUTES: JSON.stringify([route]),
        DOCUMENSO_CLOUDEVENT_DELIVERY: 'enabled',
        DOCUMENSO_CLOUDEVENT_KEY_receipt: secret(),
      };
      const headers = principal(tenantId, env.DOCUMENSO_PROD_SIGNING_SECRET);
      const app = new Hono();
      app.use(
        '/api/v2/documenso/*',
        protectProductionMutations(createLiveDocumensoAuthGuard(env), postgresTenantPolicy(prisma)),
      );
      app.route('/api/v2', createLiveF13Route(env));
      const path = '/api/v2/documenso/cloudevents-bridge';
      for (let j = 0; j < 40; j++) {
        const opts = {
          method: 'POST',
          headers: { ...headers, 'idempotency-key': randomUUID() },
          body: JSON.stringify({
            workflowId: route.workflowId,
            sourceEventType: 'invoice.created',
            targetWebhookUrl: route.targetWebhookUrl,
            deliveryGuarantee: 'AT_LEAST_ONCE',
            partitionKey: 'invoices',
            maxAttempts: 2,
            queueDelivery: true,
            eventPayload: { invoice: j + 1 },
          }),
        };
        const st = performance.now();
        const res = await app.request(path, opts);
        const obj = (await res.json()) as { record: { tenant_id: string; status: string }; latencyMs: number };
        wall.push(performance.now() - st);
        assert.equal(res.status, 201);
        assert.equal(obj.record.tenant_id, tenantId);
        assert.equal(obj.record.status, 'ENQUEUED');
        assert(Number.isFinite(obj.latencyMs));
        times.push(obj.latencyMs);
        if (j === 0) {
          assert.equal((await app.request(path, opts)).status, 200);
        }
      }
      assert.equal(await prisma.documensoCloudeventsOutboxF13.count({ where }), 40);
      assert.equal(await prisma.documensoProdUsageLedger.count({ where }), 40);
    } finally {
      await prisma.documensoCloudeventsOutboxF13.deleteMany({ where });
      await prisma.documensoProdUsageLedger.deleteMany({ where });
      await prisma.$executeRaw`DELETE FROM documenso_prod_tenant_limits WHERE tenant_id=${tenantId}`;
    }
  }
  report('Outbox insert', times);
  report('Complete authenticated route', wall);
  assert(pct(times, 0.95) < 50, 'Event enqueue P95 exceeds the 50 ms budget');
}
verify()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
