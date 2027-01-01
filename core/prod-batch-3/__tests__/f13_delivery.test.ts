import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prisma } from '@documenso/prisma';
import { PrismaClient } from '@prisma/client';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { createLiveDocumensoAuthGuard } from '../../../apps/remix/server/api/prod-auth-guard';
import { createLiveF13Route } from '../../../apps/remix/server/api/prod-batch-3/f13-mount';
import { signProdBearerToken } from '../../prod-foundation/prod_auth_guard';
import { postgresTenantPolicy, protectProductionMutations } from '../../prod-foundation/tenant-policy';
import { dispatchNext } from '../f13_delivery';
import { type postApproved, postResolved, selectPublicAddress, verifyMessage } from '../f13_https';
import { receiveR03, type WorkflowInbox } from '../f13_receiver';

it('rejects private, unsupported and mixed DNS answers before dialing', () => {
  expect(selectPublicAddress(['93.184.216.34'])).toBe('93.184.216.34');
  for (const answers of [
    [],
    ['127.0.0.1'],
    ['169.254.169.254'],
    ['192.168.0.1'],
    ['::1'],
    ['::ffff:127.0.0.1'],
    ['93.184.216.34', '10.0.0.1'],
    ['198.19.0.2'],
    ['224.0.0.5'],
  ]) {
    expect(() => selectPublicAddress(answers)).toThrow();
  }
});

it('only acknowledges signed HTTPS receipts, retries durably and replays dead letters without billing twice', async () => {
  const tenantId = randomUUID();
  const route = {
    id: 'receipt',
    tenantId,
    workflowId: 'invoices',
    targetWebhookUrl: 'https://receiver.example/accepted',
  };
  const secret = () => randomBytes(48).toString('hex');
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
  const token = signProdBearerToken(
    { tenantId, actorId: '37', roles: ['admin'], email: 'admin@example.org', exp: Math.floor(Date.now() / 1000) + 120 },
    env.DOCUMENSO_PROD_SIGNING_SECRET,
  );
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-tenant-id': tenantId };
  const app = new Hono();
  app.use(
    '/api/v2/documenso/*',
    protectProductionMutations(createLiveDocumensoAuthGuard(env), postgresTenantPolicy(prisma)),
  );
  app.route('/api/v2', createLiveF13Route(env));
  const path = '/api/v2/documenso/cloudevents-bridge';
  const create = (key: string, options = {}) =>
    app.request(path, {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': key },
      body: JSON.stringify({
        workflowId: route.workflowId,
        sourceEventType: 'invoice.created',
        targetWebhookUrl: route.targetWebhookUrl,
        deliveryGuarantee: 'AT_LEAST_ONCE',
        partitionKey: 'invoices',
        maxAttempts: 2,
        queueDelivery: true,
        eventPayload: { invoice: 19 },
        ...options,
      }),
    });
  const dir = mkdtempSync(join(tmpdir(), 'studio-tls-'));
  const where = { tenant_id: tenantId };
  const dbUrl = new URL(process.env.NEXT_PRIVATE_DATABASE_URL ?? '');
  dbUrl.searchParams.set('connection_limit', '1');
  const receiver = new PrismaClient({ datasourceUrl: dbUrl.href });
  try {
    await receiver.$executeRaw`CREATE TEMP TABLE r03_inbox (
      source text NOT NULL, event_id text NOT NULL, raw_body text NOT NULL,
      PRIMARY KEY (source, event_id))`;
    await receiver.$executeRaw`CREATE TEMP TABLE r03_jobs (event_id text NOT NULL, workflow text NOT NULL)`;
    let rollback = true;
    const inbox: WorkflowInbox = {
      commit: (event, rawBody) =>
        receiver.$transaction(async (tx) => {
          const inserted = await tx.$executeRaw`INSERT INTO r03_inbox VALUES (${event.source}, ${event.id}, ${rawBody})
            ON CONFLICT DO NOTHING`;
          if (!inserted) {
            const [prior] = await tx.$queryRaw<{ raw_body: string }[]>`SELECT raw_body FROM r03_inbox
              WHERE source = ${event.source} AND event_id = ${event.id}`;
            return prior.raw_body === rawBody ? ('duplicate' as const) : ('conflict' as const);
          }
          await tx.$executeRaw`INSERT INTO r03_jobs VALUES (${event.id}, ${event.subject})`;
          if (rollback) {
            rollback = false;
            throw new Error('Receiver transaction failed before commit');
          }
          return 'accepted' as const;
        }),
    };
    const jobs = () => receiver.$queryRaw<{ event_id: string; workflow: string }[]>`SELECT * FROM r03_jobs`;
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=receiver.example',
        '-addext',
        'subjectAltName=DNS:receiver.example',
        '-keyout',
        'key.pem',
        '-out',
        'cert.pem',
      ],
      { cwd: dir, stdio: 'ignore' },
    );
    const cert = readFileSync(join(dir, 'cert.pem'));
    const received: { id: string; body: string; valid: boolean; path: string }[] = [];
    const responses = [503, 503, 204, 302];
    const receipts: number[] = [];
    const server = createServer({ cert, key: readFileSync(join(dir, 'key.pem')) }, async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.from(chunk));
      }
      const body = Buffer.concat(chunks).toString();
      const eventId = String(req.headers['idempotency-key']);
      const message = {
        body,
        eventId,
        timestamp: String(req.headers['x-documenso-timestamp']),
        signature: String(req.headers['x-documenso-signature']).slice(3),
      };
      const key = env.DOCUMENSO_CLOUDEVENT_KEY_receipt;
      const receipt = await receiveR03(
        new Request(route.targetWebhookUrl, {
          method: 'POST',
          body,
          headers: {
            'content-type': String(req.headers['content-type']),
            'idempotency-key': eventId,
            'x-documenso-timestamp': message.timestamp,
            'x-documenso-signature': String(req.headers['x-documenso-signature']),
          },
        }),
        { ...route, key },
        inbox,
      );
      receipts.push(receipt);
      const valid =
        receipt === (receipts.length === 1 ? 503 : 204) &&
        verifyMessage(message, key) &&
        !verifyMessage({ ...message, body: `${body} ` }, key) &&
        !verifyMessage({ ...message, timestamp: '1000000000' }, key);
      received.push({ id: eventId, body, valid, path: req.url ?? '' });
      const status = responses.shift() ?? 400;
      if (status === 302) {
        res.setHeader('Location', '/unapproved');
      }
      res.writeHead(valid ? status : 401);
      res.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('No local listener');
      }
      const send: typeof postApproved = (url, message) => {
        const local = new URL(url);
        local.port = String(addr.port);
        return postResolved(local, '127.0.0.1', message, cert);
      };
      const poll = () => dispatchNext(env, route.id, send);
      expect((await create(randomUUID(), { workflowId: 'wrong' })).status).toBe(422);
      expect((await create(randomUUID(), { targetWebhookUrl: 'https://receiver.example/other' })).status).toBe(422);
      const key = randomUUID();
      const first = await create(key);
      expect(first.status).toBe(201);
      const { record } = await first.json();
      const patch = (body: unknown) =>
        app.request(`${path}/${record.id}`, { method: 'PATCH', headers, body: JSON.stringify(body) });
      expect((await patch({ status: 'ACKNOWLEDGED', expectedVersion: 1, note: 'spoof' })).status).toBe(400);
      expect((await patch({ status: 'ENQUEUED', expectedVersion: 1, lastHttpStatus: 200, note: 'spoof' })).status).toBe(
        400,
      );
      expect(await dispatchNext({ ...env, DOCUMENSO_PROD_FEATURES: '' }, route.id, send)).toBe('DISABLED');
      expect(await dispatchNext({ ...env, DOCUMENSO_PROD_TENANTS_R33_F13: randomUUID() }, route.id, send)).toBe(
        'DISABLED',
      );
      expect(await dispatchNext({ ...env, DOCUMENSO_CLOUDEVENT_KEY_receipt: '' }, route.id, send)).toBe('DISABLED');
      expect(await Promise.all([poll(), poll(), poll()])).toContain('ENQUEUED');
      expect(received).toHaveLength(1);
      expect(receipts).toEqual([503]);
      expect(await jobs()).toEqual([]);
      expect(await receiver.$queryRaw`SELECT event_id FROM r03_inbox`).toEqual([]);
      expect(await poll()).toBe('IDLE');
      const get = () => prisma.documensoCloudeventsOutboxF13.findFirstOrThrow({ where: { ...where, id: record.id } });
      expect(await get()).toMatchObject({
        version: 3,
        status: 'ENQUEUED',
        payload_json: { attemptCount: 1, lastHttpStatus: 503 },
      });
      await prisma.$executeRaw`UPDATE documenso_cloudevents_outbox_f13 SET payload_json=jsonb_set(payload_json,'{nextAttemptAt}','0') WHERE tenant_id=${tenantId} AND id=${record.id}`;
      expect(await poll()).toBe('DEAD_LETTERED');
      // The second delivery committed but its HTTP acknowledgement was lost.
      expect(receipts).toEqual([503, 204]);
      expect(await jobs()).toEqual([{ event_id: received[0].id, workflow: route.workflowId }]);
      expect(await poll()).toBe('IDLE');
      const status = await (await app.request(path, { headers })).json();
      expect(status.items[0]).toMatchObject({
        status: 'DEAD_LETTERED',
        payload: { queued: true, attemptCount: 2, replayCount: 0 },
      });
      expect((await patch({ status: 'ENQUEUED', expectedVersion: 5, note: ' ' })).status).toBe(400);
      expect((await patch({ status: 'ENQUEUED', expectedVersion: 5, note: 'Receiver recovered' })).status).toBe(200);
      expect(await poll()).toBe('ACKNOWLEDGED');
      expect(await get()).toMatchObject({
        version: 8,
        status: 'ACKNOWLEDGED',
        payload_json: { attemptCount: 1, lastHttpStatus: 204, replayCount: 1 },
      });
      expect((await patch({ status: 'ENQUEUED', expectedVersion: 8, note: 'duplicate' })).status).toBe(409);
      expect((await create(key)).status).toBe(200);
      expect(await poll()).toBe('IDLE');
      expect(await prisma.documensoProdUsageLedger.count({ where })).toBe(1);
      expect(received).toHaveLength(3);
      expect(receipts).toEqual([503, 204, 204]);
      expect(await jobs()).toEqual([{ event_id: received[0].id, workflow: route.workflowId }]);
      expect(await receiver.$queryRaw`SELECT raw_body FROM r03_inbox`).toEqual([{ raw_body: received[0].body }]);
      expect(new Set(received.map((x) => x.body)).size).toBe(1);
      expect(new Set(received.map((x) => x.id)).size).toBe(1);
      expect((await create(randomUUID())).status).toBe(201);
      expect(await poll()).toBe('DEAD_LETTERED');
      expect(await poll()).toBe('IDLE');
      expect(received).toHaveLength(4);
      expect(received.every((x) => x.valid && x.path === '/accepted')).toBe(true);
      const changed = await create(randomUUID());
      expect(changed.status).toBe(201);
      const changedId = (await changed.json()).record.id;
      await prisma.$executeRaw`UPDATE documenso_cloudevents_outbox_f13 SET payload_json=jsonb_set(payload_json,'{delivery,envelope,data,eventPayload,invoice}','20') WHERE tenant_id=${tenantId} AND id=${changedId}`;
      expect(await poll()).toBe('DEAD_LETTERED');
      expect(received).toHaveLength(4);
      // A damaged audit chain must never be advanced, billed again or delivered.
      const broken = await create(randomUUID());
      expect(broken.status).toBe(201);
      const brokenId = (await broken.json()).record.id;
      await prisma.$executeRaw`UPDATE documenso_cloudevents_outbox_f13
        SET payload_json=jsonb_set(payload_json,'{auditChain}','[]'),created_at=now()-interval '1 hour'
        WHERE tenant_id=${tenantId} AND id=${brokenId}`;
      const evidence = () =>
        prisma.documensoCloudeventsOutboxF13.findFirstOrThrow({
          where: { ...where, id: brokenId },
          select: { status: true, version: true, payload_json: true, audit_checksum: true },
        });
      const damaged = await evidence();
      const valid = await create(randomUUID(), { eventPayload: { invoice: 87 } });
      expect(valid.status).toBe(201);
      const charges = await prisma.documensoProdUsageLedger.count({ where });
      responses.push(204);
      expect(await poll()).toBe('CORRUPT');
      expect(received).toHaveLength(4);
      expect(await poll()).toBe('ACKNOWLEDGED');
      expect(await poll()).toBe('IDLE');
      expect(received).toHaveLength(5);
      expect(JSON.parse(received[4].body).data.eventPayload.invoice).toBe(87);
      expect(received[4].valid).toBe(true);
      expect(await evidence()).toEqual(damaged);
      expect(
        await prisma.documensoCloudeventsOutboxF13.count({
          where: { ...where, id: brokenId, quarantined_at: { not: null } },
        }),
      ).toBe(1);
      expect(await prisma.documensoProdUsageLedger.count({ where })).toBe(charges);
      expect((await create(randomUUID(), { queueDelivery: false })).status).toBe(201);
      expect(await poll()).toBe('IDLE');
    } finally {
      server.close();
    }
  } finally {
    await receiver.$disconnect();
    rmSync(dir, { recursive: true, force: true });
    await prisma.documensoCloudeventsOutboxF13.deleteMany({ where });
    await prisma.documensoProdUsageLedger.deleteMany({ where });
    await prisma.$executeRaw`DELETE FROM documenso_prod_tenant_limits WHERE tenant_id=${tenantId}`;
  }
}, 20000);
