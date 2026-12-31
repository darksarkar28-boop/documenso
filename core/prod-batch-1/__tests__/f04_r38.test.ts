import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { createLiveDocumensoAuthGuard } from '../../../apps/remix/server/api/prod-auth-guard';
import { createLiveF04Route } from '../../../apps/remix/server/api/prod-batch-1/f04-mount';
import { signProdBearerToken } from '../../prod-foundation/prod_auth_guard';
import { seedStudioAdmin, seedStudioEnvelope } from '../../prod-foundation/studio-fixtures';
import { postgresTenantPolicy, protectProductionMutations } from '../../prod-foundation/tenant-policy';
import { type F04StructuredField, f04CreateSchema, validateEmbeddedSdkConfig } from '../f04_embedded_sdk';
import { assessFields, type FieldScorer, r38FieldScorer } from '../f04_r38';

const fields: F04StructuredField[] = [
  { key: 'sign', type: 'signature', required: true },
  { key: 'date', type: 'date', required: true },
];
const fallback = { complianceScore: 1, calibrationApplied: false };
const token = randomBytes(32).toString('hex');
type Query = Parameters<FieldScorer['score']>[0];
const reply = ({ requestId, tenantKey, source }: Query) => {
  let start = 0;
  return {
    requestId,
    tenantKey,
    spans: source.split('\n').map((line) => {
      const span = { start, end: start + line.length, confidence: 0.75 };
      start = span.end + 1;
      return span;
    }),
  };
};

it('requires complete, ordered evidence bound to a single tenant and request', async () => {
  const adapter = { tenantKey: (tenant: string) => tenant, score: async (input: Query) => reply(input) };
  expect(await assessFields(undefined, 'org', fields, fallback)).toEqual(fallback);
  expect(await assessFields(adapter, 'org', [], fallback)).toEqual(fallback);
  for (const mutate of [
    (r: ReturnType<typeof reply>) => ({ ...r, requestId: randomUUID() }),
    (r: ReturnType<typeof reply>) => ({ ...r, tenantKey: 'foreign' }),
    (r: ReturnType<typeof reply>) => ({ ...r, spans: r.spans.slice(1) }),
    (r: ReturnType<typeof reply>) => ({ ...r, spans: r.spans.reverse() }),
    (r: ReturnType<typeof reply>) => ({ ...r, spans: r.spans.map((x) => ({ ...x, end: x.end + 1 })) }),
    (r: ReturnType<typeof reply>) => ({ ...r, spans: r.spans.map((x) => ({ ...x, confidence: 1.01 })) }),
    (r: ReturnType<typeof reply>) => ({ ...r, allowedOrigins: ['https://untrusted.invalid'] }),
  ]) {
    expect(
      await assessFields({ ...adapter, score: async (input) => mutate(reply(input)) }, 'org', fields, fallback),
    ).toEqual(fallback);
  }
  expect(r38FieldScorer({})).toBeUndefined();
  for (const endpoint of [
    'http://external.invalid',
    'https://user@external.invalid',
    'https://external.invalid/?q=1',
    'file:///tmp/fields',
    '',
  ]) {
    expect(() => r38FieldScorer({ DOCUMENSO_R38_FIELDS_URL: endpoint, DOCUMENSO_R38_FIELDS_TOKEN: token })).toThrow();
  }
  expect(() => r38FieldScorer({ DOCUMENSO_R38_FIELDS_URL: 'https://fields.example.org' })).toThrow();
});

it('calibrates only verified field declarations, preserves replays and falls back on transport and schema failures', async () => {
  const tenantId = randomUUID();
  const other = randomUUID();
  const admin = await seedStudioAdmin(tenantId);
  const signingSecret = randomBytes(48).toString('hex');
  const secret = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const inputs: Query[] = [];
  let mode = 'ok';
  const probes: boolean[] = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/healthz') {
      probes.push(Boolean(req.headers.authorization));
      res.writeHead(mode === 'ok' ? 204 : 503).end();
      return;
    }
    if (req.method !== 'POST' || req.headers.authorization !== 'Bearer ' + token) {
      res.writeHead(403).end();
      return;
    }
    let data = '';
    for await (const chunk of req) {
      data += chunk;
    }
    const input = JSON.parse(data) as Query;
    inputs.push(input);
    res.setHeader('Content-Type', 'application/json');
    if (mode === 'busy') {
      res.writeHead(429, { 'retry-after': '60' }).end();
      return;
    }
    if (mode === 'offline') {
      res.writeHead(503).end();
      return;
    }
    if (mode === 'redirect') {
      res.writeHead(307, { location: '/other' }).end();
      return;
    }
    if (mode === 'oversize') {
      res.write('x'.repeat(17000));
      res.end();
      return;
    }
    if (mode === 'invalid') {
      res.end('{');
      return;
    }
    if (mode === 'stalled-body') {
      res.write('{"spans":[');
      return;
    }
    if (mode === 'timeout') {
      return;
    }
    res.end(JSON.stringify(reply(input)));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected HTTP port');
    }
    const env = {
      DOCUMENSO_PROD_FEATURES: 'R33-F04',
      DOCUMENSO_PROD_TENANTS_R33_F04: tenantId + ',' + other,
      DOCUMENSO_PROD_SIGNING_SECRET: signingSecret,
      DOCUMENSO_EMBED_SIGNING_KEY: secret,
      DOCUMENSO_R38_FIELDS_URL: 'http://127.0.0.1:' + address.port + '/fields',
      DOCUMENSO_R38_FIELDS_TOKEN: token,
    };
    const scorer = r38FieldScorer(env);
    if (!scorer) {
      throw new Error('Expected scorer');
    }
    expect(scorer.tenantKey('b')).not.toBe(scorer.tenantKey(tenantId));
    const app = new Hono();
    app.use(
      '/documenso/*',
      protectProductionMutations(createLiveDocumensoAuthGuard(env), postgresTenantPolicy(prisma)),
    );
    app.route('/', createLiveF04Route(env));
    const { documentId } = await seedStudioEnvelope(tenantId, admin.user.id, 'R33-F04');
    const key = randomUUID();
    const send = async (body: unknown, id?: string, tenant = tenantId) => {
      const ticket = signProdBearerToken(
        {
          tenantId: tenant,
          roles: ['admin'],
          email: admin.user.email,
          actorId: String(admin.user.id),
          exp: Math.floor(Date.now() / 1000) + 180,
        },
        signingSecret,
      );
      const res = await app.request(
        id ? '/documenso/embedded-sdk/' + id : '/documenso/embedded-white-label-signing-sdk',
        {
          method: id ? 'PATCH' : 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer ' + ticket,
            'x-tenant-id': tenant,
            'idempotency-key': key,
          },
          body: JSON.stringify(body),
        },
      );
      return { status: res.status, body: await res.json() };
    };
    const request = {
      documentId,
      signerEmail: 'embedded-signer@acme.example',
      allowedOrigins: ['https://embed.example.org'],
      metadata: { note: 'private' },
      structuredOutputFields: fields,
    };
    const first = await send(request);
    expect(first.status).toBe(201);
    const created = first.body;
    expect(created.complianceScore).toBe(0.9);
    expect(created.record.payload_json.grounding).toEqual(reply(inputs[0]).spans);
    expect(Object.keys(inputs[0]).sort()).toEqual(['requestId', 'source', 'tenantKey']);
    expect(inputs[0].source).toBe(fields.map((field) => JSON.stringify(field)).join('\n'));
    expect(inputs[0].tenantKey).toBe(scorer.tenantKey(tenantId));
    expect(JSON.stringify(created)).not.toContain(token);
    mode = 'offline';
    const replay = (await send(request)).body;
    expect(replay).toMatchObject({ ok: true, status: 200, complianceScore: 0.9, record: { id: created.record.id } });
    const change = (await send({ expectedVersion: 1, structuredOutputFields: fields }, created.record.id)).body;
    expect(change.complianceScore).toBe(1);
    expect(change.record.payload_json.grounding).toBeUndefined();
    mode = 'ok';
    const again = (await send({ expectedVersion: 2, structuredOutputFields: fields }, created.record.id)).body;
    expect(again).toMatchObject({ ok: true, complianceScore: 0.9 });
    const before = inputs.length;
    const denied = await send({ expectedVersion: 3, structuredOutputFields: fields }, created.record.id, other);
    expect(denied.status).toBe(404);
    const revoke = (await send({ expectedVersion: 3, status: 'REVOKED' }, created.record.id)).body;
    expect(revoke.ok).toBe(true);
    expect(inputs).toHaveLength(before);
    const config = f04CreateSchema.parse(request);
    const latency: number[] = [],
      local: number[] = [];
    for (let i = 0; i < 40; i++) {
      const started = performance.now();
      const valid = validateEmbeddedSdkConfig(config);
      local.push(performance.now() - started);
      if (!valid.ok) {
        throw new Error('Expected local validation');
      }
      const scored = await assessFields(scorer, tenantId, fields, valid);
      latency.push(performance.now() - started);
      expect(scored.complianceScore).toBe(0.9);
    }
    const p95 = (times: number[]) => times.sort((a, b) => a - b)[37];
    console.log('R38 loopback and local validation P95 (ms)', p95(latency), p95(local));
    expect(p95(latency)).toBeLessThan(950);
    expect(p95(local)).toBeLessThan(35);
    const degraded: number[] = [];
    for (mode of ['offline', 'invalid', 'oversize', 'redirect', 'timeout', 'stalled-body']) {
      // Each outage must reach the receiver even after earlier failures.
      const isolated = r38FieldScorer(env);
      const requests = inputs.length;
      const started = performance.now();
      expect(await assessFields(isolated, tenantId, fields, fallback)).toEqual(fallback);
      const elapsed = performance.now() - started;
      expect(inputs.length - requests, mode).toBe(mode === 'offline' ? 4 : 1);
      degraded.push(elapsed);
      expect(elapsed, mode).toBeLessThan(500);
    }
    let clock = 1000;
    const recovering = r38FieldScorer(env, () => clock);
    mode = 'busy';
    const initial = inputs.length;
    for (let attempt = 0; attempt < 5; attempt++) {
      expect(await assessFields(recovering, tenantId, fields, fallback)).toEqual(fallback);
    }
    expect(inputs.length - initial).toBe(5);
    mode = 'ok';
    expect((await assessFields(recovering, other, fields, fallback)).complianceScore).toBe(0.9);
    const offline: number[] = [];
    const types = ['signature', 'text', 'date', 'checkbox', 'number'] as const;
    let compliant = 0;
    const calibrated = r38FieldScorer(env);
    let grounded = 0;
    for (let sample = 1; sample <= 50; sample++) {
      const structuredOutputFields = Array.from({ length: sample }, (_, i) => ({
        key: 'field_' + i,
        type: types[i % types.length],
        required: i % 2 === 0,
      }));
      const started = performance.now();
      const parsed = f04CreateSchema.parse({ ...request, structuredOutputFields });
      const validated = validateEmbeddedSdkConfig(parsed);
      if (!validated.ok) {
        throw new Error('Expected valid declarations');
      }
      const assessment = await assessFields(recovering, tenantId, parsed.structuredOutputFields, validated);
      offline.push(performance.now() - started);
      expect(assessment).toEqual(fallback);
      const external = await assessFields(calibrated, other, parsed.structuredOutputFields, validated);
      const evidence = external.grounding;
      if (
        external.calibrationApplied &&
        evidence?.length === sample &&
        evidence.every(
          (span, i) =>
            span.confidence === 0.75 &&
            span.end - span.start === JSON.stringify(parsed.structuredOutputFields[i]).length,
        )
      ) {
        grounded++;
      }
      if (assessment.complianceScore === 1 && !assessment.calibrationApplied && !assessment.grounding) {
        compliant++;
      }
    }
    expect(inputs.length - initial).toBe(56);
    expect(grounded / offline.length).toBeGreaterThan(0.95);
    expect(compliant / offline.length).toBeGreaterThan(0.95);
    const offlineP95 = offline.sort((a, b) => a - b)[Math.ceil(offline.length * 0.95) - 1];
    expect(offlineP95).toBeLessThan(35);
    clock += 15000;
    mode = 'busy';
    expect(await assessFields(recovering, tenantId, fields, fallback)).toEqual(fallback);
    mode = 'ok';
    clock += 14999;
    expect(await assessFields(recovering, tenantId, fields, fallback)).toEqual(fallback);
    clock++;
    const [fresh, concurrent] = await Promise.all([
      assessFields(recovering, tenantId, fields, fallback),
      assessFields(recovering, tenantId, fields, fallback),
    ]);
    expect(concurrent).toEqual(fallback);
    expect(fresh.complianceScore).toBe(0.9);
    expect(probes).toEqual([false, false]);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        'R33-F04 open-circuit parse, validation and assessment P95 ' +
          offlineP95.toFixed(3) +
          ' ms, compliant local assessments ' +
          compliant +
          '/50, grounded loopback responses ' +
          grounded +
          '/50.\n',
      );
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        'R33-F04 local validation P95 ' +
          p95(local).toFixed(3) +
          ' ms, R38 loopback P95 ' +
          p95(latency).toFixed(2) +
          ' ms (40 samples each), slowest of six fallback paths ' +
          Math.max(...degraded).toFixed(2) +
          ' ms.\n',
      );
    }
  } finally {
    server.closeAllConnections();
    server.close();
    await admin.cleanup();
    await prisma.$executeRaw`DELETE FROM documenso_prod_tenant_limits WHERE tenant_id IN (${tenantId},${other})`;
    await prisma.documensoCoreF04StateF04.deleteMany({
      where: {
        tenant_id: tenantId,
      },
    });
    await prisma.documensoProdUsageLedger.deleteMany({
      where: {
        tenant_id: tenantId,
      },
    });
  }
}, 20000);

it('accepts only bare signing origins and isolates insecure development URLs to loopback', () => {
  const valid = f04CreateSchema.parse({
    documentId: 'doc',
    signerEmail: 'signer@example.org',
    allowedOrigins: ['https://PORTAL.example.org:443/', 'https://portal.example.org'],
  });
  expect(validateEmbeddedSdkConfig(valid)).toMatchObject({
    ok: true,
    normalizedOrigins: ['https://portal.example.org'],
  });
  for (const origin of [
    ' ',
    '*',
    'javascript:void(0)',
    'not a URL',
    'ftp://example.org',
    'http://localhost',
    'https://user:secret@example.org',
    'https://example.org?',
    'https://example.org#',
    'https://example.org/path/..',
    'https://example.org/path',
    'https://example.org/@domain',
  ]) {
    const result = validateEmbeddedSdkConfig({ ...valid, allowedOrigins: [origin] });
    expect(result, origin).toMatchObject({ ok: false, code: 'INVALID_ORIGIN' });
    expect(JSON.stringify(result)).not.toContain('secret');
  }
  expect(
    validateEmbeddedSdkConfig({ ...valid, productionMode: false, allowedOrigins: ['http://external.example.org'] }).ok,
  ).toBe(false);
  expect(
    validateEmbeddedSdkConfig({
      ...valid,
      productionMode: false,
      allowedOrigins: ['http://[::1]:8080'],
      redirectUrl: 'http://localhost/done',
    }),
  ).toMatchObject({ ok: true });
  for (const url of [
    '',
    'data:text/html,hello',
    'not a URL',
    'http://localhost',
    'https://user:secret@host.test',
    'http://external.example.org',
  ]) {
    expect(validateEmbeddedSdkConfig({ ...valid, redirectUrl: url })).toMatchObject({ ok: false, code: 'INVALID_URL' });
    expect(validateEmbeddedSdkConfig({ ...valid, theme: { ...valid.theme, logoUrl: url } })).toMatchObject({
      ok: false,
      code: 'INVALID_URL',
    });
  }
  for (const url of ['ftp://host.test', 'http://external.example.org']) {
    expect(validateEmbeddedSdkConfig({ ...valid, productionMode: false, redirectUrl: url })).toMatchObject({
      ok: false,
      code: 'INVALID_URL',
    });
  }
  expect(validateEmbeddedSdkConfig({ ...valid, theme: { ...valid.theme, textColor: 'transparent' } })).toMatchObject({
    ok: false,
    code: 'INVALID_PALETTE',
  });
});
