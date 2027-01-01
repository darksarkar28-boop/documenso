import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once, setMaxListeners } from 'node:events';
import { appendFileSync } from 'node:fs';
import { Hono } from 'hono';
import { WebSocket } from 'ws';
import { placementSockets } from '../../core/prod-batch-1/f03_collab';
import { tenantFeatureGuard } from '../../core/prod-foundation/feature-access';
import { createProdAuthGuard, signProdBearerToken } from '../../core/prod-foundation/prod_auth_guard';

const subscribers = 50;
const rounds = 600;
const percentile = (times: number[]) => [...times].sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1];

async function measurePlacements() {
  const app = new Hono();
  let version = 1;
  let reads = 0;
  let checks = 0;
  const path = '/api/v2/documenso/auto-fields/draft';
  const tenant = 'studio-test';
  const secret = randomBytes(48).toString('hex');
  const guard = tenantFeatureGuard(
    createProdAuthGuard({
      getSigningSecret: () => secret,
      findApiTokenByHash: async () => null,
      findSessionMembership: async () => null,
    }),
    'R33-F03',
    { DOCUMENSO_PROD_FEATURES: 'R33-F03', DOCUMENSO_PROD_TENANTS_R33_F03: tenant },
  );
  app.use('*', async (c, next) => {
    const result = await guard.authenticate(
      { authorization: c.req.header('authorization'), requestedTenantId: c.req.header('x-tenant-id') },
      { requiredRole: 'admin' },
    );
    if (!result.ok || result.principal.actorId !== '42') {
      return c.json({}, 403);
    }
    return next();
  });
  // Isolate the binary transport. The database contract runs separately.
  app.get(path, (c) => {
    reads++;
    return c.json({ record: { version } });
  });
  app.patch(path, async (c) => {
    const { expectedVersion } = await c.req.json();
    if (expectedVersion !== version) {
      return c.json({}, 409);
    }
    return c.json({ version: ++version });
  });
  const host = placementSockets(app, 0, {
    authenticate: (headers, options) => {
      checks++;
      return guard.authenticate(headers, options);
    },
  });
  await once(host, 'listening');
  const addr = host.address();
  assert(addr && typeof addr === 'object');
  const url = `ws://127.0.0.1:${addr.port}/v1/placements/draft`;
  const connect = (i: number) => {
    const ticket = signProdBearerToken(
      {
        tenantId: tenant,
        actorId: '42',
        roles: ['admin'],
        email: 'sender@example.org',
        exp: Math.floor(Date.now() / 1000) + 180 + i,
      },
      secret,
    );
    return new WebSocket(url, { headers: { authorization: `Bearer ${ticket}`, 'x-tenant-id': tenant } });
  };
  // Bound the whole fixture with one signal. Allocating a separate timer
  // per frame puts 30,000 timers on the same event loop as the server.
  const signal = AbortSignal.timeout(90000);
  setMaxListeners(subscribers + 2, signal);
  const receive = async (c: WebSocket, v: number) => {
    const [bytes, binary] = await once(c, 'message', { signal });
    assert(binary);
    assert.equal(JSON.parse(bytes.toString()).record.version, v);
  };
  const clients = Array.from({ length: subscribers }, (_, i) => connect(i));
  try {
    await Promise.all(clients.map((c) => receive(c, version)));
    const roundTrips: number[] = [],
      catchups: number[] = [];
    for (let i = 0; i < rounds; i++) {
      const next = version + 1;
      const change = Buffer.from(
        JSON.stringify({
          version: 1,
          type: 'delta',
          update: {
            expectedVersion: version,
            deltas: [
              {
                operation: 'UPSERT',
                fieldType: 'SIGNATURE',
                fieldId: 'sig',
                recipientRole: 'SIGNER_1',
                page: 1,
                x: 0.1,
                y: 0.2,
                width: 0.2,
                height: 0.1,
                confidence: 1,
                lamportClock: next,
                actorId: '42',
                vectorClock: { '42': next },
              },
            ],
          },
        }),
      );
      const notifications = Promise.all(clients.map((c) => receive(c, next)));
      const start = performance.now();
      clients[0].send(change);
      await notifications;
      roundTrips.push(performance.now() - start);
      const last = clients.length - 1;
      const closed = once(clients[last], 'close', { signal });
      clients[last].terminate();
      await closed;
      const resume = performance.now();
      clients[last] = connect(last);
      await receive(clients[last], next);
      catchups.push(performance.now() - resume);
    }
    const p95 = percentile(roundTrips);
    const reconnect = Math.max(...catchups);
    const summary = `Across ${rounds} binary changes and ${subscribers} authorized sockets for one sender, delivery to all peers measured ${p95.toFixed(2)} ms P95. Maximum reconnect was ${reconnect.toFixed(2)} ms. The loopback fixture exercises real signed session checks and an in-memory snapshot endpoint.\n`;
    console.log(summary);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
    }
    assert.equal(reads, subscribers + 2 * rounds);
    assert.equal(checks, subscribers * rounds);
    assert(p95 < 45);
    assert(reconnect < 250);
  } finally {
    for (const c of clients) {
      c.terminate();
    }
    host.close();
  }
}
measurePlacements().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
