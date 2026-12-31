import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { prisma } from '@documenso/prisma';
import { expect, it } from 'vitest';
import { hmacSha256Hex } from '../../prod-batch-1/shared_primitives';
import { createObserver } from '../f11_observer';
import { replayPriority } from '../f11_priority';

it('retains saturated priority traffic during an outage and replays it after a restart', async () => {
  const tenant = randomUUID();
  const key = randomUUID();
  const ref = hmacSha256Hex('studio:telemetry:v1:' + tenant, key);
  const delivered: string[] = [];
  let ready = false;
  let invalid: string | undefined;
  let privateLeak = false;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
    }
    if (!ready) {
      res.writeHead(503).end();
      return;
    }
    if (invalid !== undefined) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write(invalid);
      res.end();
      return;
    }
    if (body.includes(tenant) || body.includes(key)) {
      privateLeak = true;
    }
    const spans = JSON.parse(body).resourceSpans[0].scopeSpans[0].spans;
    for (const span of spans) {
      delivered.push(span.traceId);
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('No listener');
    }
    const env = { DOCUMENSO_STUDIO_OTLP_ORIGIN: 'http://127.0.0.1:' + address.port };
    const observer = createObserver(env, () => key);
    for (let i = 0; i < 1072; i++) {
      if (i % 3 === 0) {
        observer.observe(tenant, 'POST', 201, 4, 'usage-anomaly');
      } else if (i % 3 === 1) {
        observer.observe(tenant, 'GET', 503, 20);
      } else {
        observer.observe(tenant, 'GET', 200, 1300);
      }
    }
    await observer.drain();
    expect(observer.snapshot(tenant).retained).toBe(1072);
    expect(observer.snapshot(tenant).storageFailures).toBe(0);
    expect(await replayPriority(env, randomUUID())).toBe(0);
    await expect(replayPriority(env, ref)).rejects.toThrow('confirm');
    const [count] = await prisma.$queryRaw<
      { total: number }[]
    >`SELECT count(*)::int as total FROM documenso_f11_priority_spans WHERE tenant_ref=${ref}`;
    expect(count.total).toBe(1072);
    await prisma.$executeRaw`UPDATE documenso_f11_priority_spans SET due_at=now() WHERE tenant_ref=${ref}`;
    ready = true;
    for (invalid of [
      '[]',
      '{"error":"gateway unavailable"}',
      '{"partialSuccess":{"rejectedSpans":false}}',
      '{"partialSuccess":{"rejectedSpans":"1"}}',
      ' '.repeat(16384) + '{}',
    ]) {
      await expect(replayPriority(env, ref)).rejects.toThrow('confirm');
      const restored = await prisma.$executeRaw`UPDATE documenso_f11_priority_spans SET due_at=now()
        WHERE tenant_ref=${ref} AND lease IS NULL`;
      expect(restored).toBe(1072);
    }
    invalid = undefined;
    for (let batch = 0; batch < 18; batch++) {
      await Promise.all([replayPriority(env, ref), replayPriority(env, ref)]);
    }
    expect(await replayPriority(env, ref)).toBe(0);
    expect(privateLeak).toBe(false);
    expect(delivered).toHaveLength(1072);
    expect(new Set(delivered).size).toBe(1072);
  } finally {
    server.close();
    await prisma.$executeRaw`DELETE FROM documenso_f11_priority_spans WHERE tenant_ref=${ref}`;
  }
}, 30000);

it('exports a full burst and drains a sparse tail with unique OTLP identifiers across key rotation', async () => {
  const batches: { traceId: string; spanId: string }[][] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
    }
    batches.push(JSON.parse(body).resourceSpans[0].scopeSpans[0].spans);
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Missing OTLP listener');
    }
    let key = randomUUID();
    const observer = createObserver({ DOCUMENSO_STUDIO_OTLP_ORIGIN: 'http://127.0.0.1:' + address.port }, () => key);
    const tenant = randomUUID();
    for (let i = 0; i < 129; i++) {
      observer.observe(tenant, 'GET', 503, 10);
    }
    await observer.drain();
    expect(batches.map((batch) => batch.length)).toEqual([128, 1]);
    expect(observer.snapshot(tenant)).toMatchObject({ accepted: 129, failed: 0 });
    key = randomUUID();
    observer.observe(tenant, 'POST', 400, 1);
    await observer.drain();
    expect(observer.snapshot(tenant)).toMatchObject({ accepted: 1, errors: 0, clientErrors: 1 });
    const spans = batches.flat();
    expect(new Set(spans.map((span) => span.traceId)).size).toBe(130);
    expect(new Set(spans.map((span) => span.spanId)).size).toBe(130);
    for (const span of spans) {
      expect(span.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(span.spanId).toMatch(/^[0-9a-f]{16}$/);
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
