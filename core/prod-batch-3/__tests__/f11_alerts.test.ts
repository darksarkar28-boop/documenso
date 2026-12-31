import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, it } from 'vitest';
import { alertDispatcher, r07Sink, type StudioAlert } from '../f11_alerts';
import { createObserver } from '../f11_observer';

const token = randomBytes(32).toString('hex');
const settings = (url: string) => ({ DOCUMENSO_R07_ALERT_URL: url, DOCUMENSO_R07_ALERT_TOKEN: token });
it('sends only pseudonymous breaches and retries with the same delivery id', async () => {
  const deliveries: { id: unknown; auth: unknown; body: string }[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const part of req) {
      body += part;
    }
    deliveries.push({ id: req.headers['idempotency-key'], auth: req.headers.authorization, body });
    res.writeHead(deliveries.length === 1 ? 503 : 204).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('No port');
    }
    const observer = createObserver(settings(`http://127.0.0.1:${address.port}/alerts`), () => token);
    const tenant = randomUUID();
    observer.observe(tenant, 'GET', 200, 16);
    observer.observe(tenant, 'POST', 201, 8, 'usage-anomaly');
    observer.observe(tenant, 'POST', 201, 9, 'usage-anomaly');
    await expect.poll(() => observer.snapshot(tenant).alertsSent).toBe(1);
    expect(deliveries).toHaveLength(2);
    expect(deliveries[0]).toEqual(deliveries[1]);
    const alert = JSON.parse(deliveries[1].body) as StudioAlert;
    expect(alert).toMatchObject({
      version: 1,
      id: deliveries[0].id,
      reason: 'usage-anomaly',
      durationMs: 8,
      tenantRef: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(deliveries[0].auth).toBe(`Bearer ${token}`);
    expect(deliveries[0].body).not.toContain(tenant);
    expect(deliveries[0].body).not.toContain(token);
    expect(observer.snapshot(tenant).alertsDropped).toBe(1);
    expect(observer.snapshot(randomUUID()).alertsSent).toBe(0);
    observer.observe(tenant, 'GET', 500, 2);
    observer.observe(tenant, 'GET', 200, 1000);
    await expect.poll(() => observer.snapshot(tenant).alertsSent).toBe(3);
    expect(
      deliveries
        .slice(2)
        .map((item) => JSON.parse(item.body).reason)
        .sort(),
    ).toEqual(['service-error', 'slow-request']);
    expect(observer.snapshot(tenant).burnRate).toBe(200);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
it('fails closed on invalid setup, honors opt-out and bounds unavailable destinations', async () => {
  for (const url of ['http://example.invalid', 'https://u@host.invalid', 'https://x.invalid/?secret=abc']) {
    expect(() => r07Sink(settings(url))).toThrow();
  }
  expect(() => r07Sink({ DOCUMENSO_R07_ALERT_TOKEN: token })).toThrow();
  expect(() => r07Sink({ ...settings('https://r07.invalid'), DOCUMENSO_PROD_SIGNING_SECRET: token })).toThrow();
  expect(r07Sink({ ...settings('https://r07.invalid'), DOCUMENSO_DISABLE_TELEMETRY: '1' })).toBeUndefined();
  const counters = { alertsSent: 0, alertsFailed: 0, alertsDropped: 0 };
  const dispatch = alertDispatcher({
    async send() {
      throw new Error('unavailable');
    },
  });
  for (let i = 0; i < 33; i++) {
    dispatch(String(i), 'slo-breach', 201, 4, counters);
  }
  expect(counters.alertsDropped).toBe(1);
  await expect.poll(() => counters.alertsFailed).toBe(32);
  expect(counters.alertsSent).toBe(0);
});

it('rolls the exact 256-sample window, limits tenants and discards state after rotation', () => {
  let key = randomBytes(32).toString('hex');
  const observer = createObserver({}, () => key);
  observer.observe('old', 'GET', 500, 1000);
  for (let i = 0; i < 256; i++) {
    observer.observe('old', 'GET', 200, i);
  }
  expect(observer.snapshot('old')).toMatchObject({ samples: 256, errors: 0, slow: 0, p95: 243, p99: 253 });
  for (let i = 0; i < 128; i++) {
    observer.observe(String(i), 'GET', 200, i);
  }
  expect(observer.snapshot('old').samples).toBe(0);
  expect(observer.snapshot('127').samples).toBe(1);
  key = randomBytes(32).toString('hex');
  expect(observer.snapshot('127').samples).toBe(0);
});

it('bounds transient alert retries, keeps tenants isolated and requires anonymous recovery', async () => {
  let clock = 100;
  let healthy = false;
  const ids: unknown[] = [];
  const probes: boolean[] = [];
  const server = createServer((req, res) => {
    req.resume();
    if (req.url === '/healthz') {
      probes.push(Boolean(req.headers.authorization));
      res.writeHead(healthy ? 204 : 503).end();
      return;
    }
    ids.push(req.headers['idempotency-key']);
    if (ids.length <= 4) {
      res.writeHead(ids.length === 1 ? 429 : 503).end();
    } else if (!healthy) {
      res.writeHead(429, { 'Retry-After': '60' }).end();
    } else {
      res.writeHead(204).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('No loopback address');
    }
    const sink = r07Sink(settings('http://127.0.0.1:' + address.port + '/alerts'), () => clock);
    if (!sink) {
      throw new Error('Missing alert sink');
    }
    const send = (tenantRef = 'first') =>
      sink.send({
        version: 1,
        id: randomUUID(),
        tenantRef,
        at: new Date(clock).toISOString(),
        reason: 'slo-breach',
        durationMs: 1000,
        status: 503,
      });
    for (let i = 0; i < 5; i++) {
      await expect(send()).rejects.toThrow('not accepted');
    }
    expect(ids).toHaveLength(8);
    expect(new Set(ids.slice(0, 4)).size).toBe(1);
    await expect(send()).rejects.toThrow('circuit open');
    healthy = true;
    await send('second');
    expect(ids).toHaveLength(9);
    healthy = false;
    clock += 15000;
    await expect(send()).rejects.toThrow('probe rejected');
    healthy = true;
    clock += 14999;
    await expect(send()).rejects.toThrow('circuit open');
    clock++;
    const fresh = send();
    await expect(send()).rejects.toThrow('circuit open');
    await fresh;
    expect(ids).toHaveLength(10);
    expect(probes).toEqual([false, false]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
