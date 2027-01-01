import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';
import { createLiveF11Route } from '../../apps/remix/server/api/prod-batch-3/f11-mount';
import { createObserver } from '../../core/prod-batch-3/f11_observer';
import { signProdBearerToken } from '../../core/prod-foundation/prod_auth_guard';

const micros = (start: NodeJS.CpuUsage) => {
  const delta = process.cpuUsage(start);
  return delta.user + delta.system;
};

async function run() {
  assert(process.argv.includes('--disposable') && process.env.CI === 'true');
  assert.equal(new URL(process.env.NEXT_PRIVATE_DATABASE_URL ?? '').hostname, '127.0.0.1');
  const tenantId = randomUUID();
  const secret = randomBytes(48).toString('hex');
  const alertSecret = randomBytes(32).toString('hex');
  const app = new Hono();
  app.route(
    '/api/v2',
    createLiveF11Route({
      DOCUMENSO_PROD_FEATURES: 'R33-F11',
      DOCUMENSO_PROD_TENANTS_R33_F11: tenantId,
      DOCUMENSO_PROD_SIGNING_SECRET: secret,
      DOCUMENSO_DISABLE_TELEMETRY: 'true',
    }),
  );
  const token = signProdBearerToken(
    { tenantId, actorId: '37', roles: ['admin'], email: 'cpu@example.org', exp: Math.floor(Date.now() / 1000) + 600 },
    secret,
  );
  const headers = { authorization: 'Bearer ' + token, 'x-tenant-id': tenantId };
  const get = async () => {
    const started = performance.now();
    const response = await app.request('/api/v2/documenso/telemetry-slo', { headers });
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    return performance.now() - started;
  };
  let delivered = 0;
  let attempts = 0;
  const receiver = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
    }
    if (req.url === '/alerts' && req.headers.authorization === 'Bearer ' + alertSecret) {
      attempts++;
      res.writeHead(attempts % 2 ? 503 : 204).end();
      return;
    }
    if (req.url !== '/v1/traces') {
      res.writeHead(404).end();
      return;
    }
    delivered += JSON.parse(body).resourceSpans[0].scopeSpans[0].spans.length;
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  try {
    const address = receiver.address();
    assert(address && typeof address !== 'string');
    const origin = 'http://127.0.0.1:' + address.port;
    const observe = async (durations: number[]) => {
      const start = process.cpuUsage();
      const observer = createObserver(
        {
          DOCUMENSO_STUDIO_OTLP_ORIGIN: origin,
          DOCUMENSO_R07_ALERT_URL: origin + '/alerts',
          DOCUMENSO_R07_ALERT_TOKEN: alertSecret,
        },
        () => secret,
      );
      for (const [i, duration] of durations.entries()) {
        observer.observe(tenantId, 'GET', i === 0 ? 503 : 200, duration);
      }
      await observer.drain();
      const cpu = micros(start);
      const snapshot = observer.snapshot(tenantId);
      assert.equal(snapshot.accepted + snapshot.unsampled, durations.length);
      assert.equal(snapshot.failed, 0);
      assert.equal(snapshot.alertsSent, 1);
      return { cpu, accepted: snapshot.accepted };
    };
    const warm: number[] = [];
    for (let i = 0; i < 100; i++) {
      warm.push(await get());
    }
    await observe(warm);
    attempts = 0;
    delivered = 0;
    let base = 0;
    let total = 0;
    let exported = 0;
    for (let run = 0; run < 4; run++) {
      const durations: number[] = [];
      const start = process.cpuUsage();
      for (let i = 0; i < 1024; i++) {
        durations.push(await get());
      }
      base += micros(start);
      const sample = await observe(durations);
      total += sample.cpu;
      exported += sample.accepted;
    }
    assert.equal(attempts, 8);
    assert.equal(delivered, exported);
    assert(exported > 4);
    const percent = (total * 100) / base;
    console.log(
      '4096 authenticated GETs, baseline CPU us',
      base,
      'observer, exports, receiver and alert retries us',
      total,
      'spans',
      exported,
      'overhead %',
      percent.toFixed(3),
    );
    assert(percent < 1.5, 'Total instrumentation CPU must remain below 1.5%');
  } finally {
    receiver.closeAllConnections();
    receiver.close();
    await prisma.$disconnect();
  }
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
