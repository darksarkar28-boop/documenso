import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { env as processEnvironment } from 'node:process';
import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createLiveDocumensoAuthGuard } from '../../../apps/remix/server/api/prod-auth-guard';
import { createLiveF03Route } from '../../../apps/remix/server/api/prod-batch-1/f03-mount';
import { tenantFeatureGuard } from '../../prod-foundation/feature-access';
import { signProdBearerToken } from '../../prod-foundation/prod_auth_guard';
import { seedStudioAdmin, seedStudioEnvelope } from '../../prod-foundation/studio-fixtures';
import { postgresTenantPolicy, protectProductionMutations } from '../../prod-foundation/tenant-policy';
import { placementSockets } from '../f03_collab';
import { changedPlacements } from '../f03_revisions';

it('delivers committed REST and remote worker edits, resumes, and denies a revoked sender', async () => {
  const tenantId = randomUUID();
  const admin = await seedStudioAdmin(tenantId);
  const secret = randomBytes(48).toString('hex');
  const env = {
    DOCUMENSO_PROD_SIGNING_SECRET: secret,
    DOCUMENSO_PROD_FEATURES: 'R33-F03',
    DOCUMENSO_PROD_TENANTS_R33_F03: tenantId,
  };
  const guard = createLiveDocumensoAuthGuard(env);
  const gated = tenantFeatureGuard(guard, 'R33-F03', env);
  const mount = () => {
    const app = new Hono();
    app.use('/api/v2/documenso/*', protectProductionMutations(guard, postgresTenantPolicy(prisma)));
    app.route('/api/v2', createLiveF03Route(env));
    return app;
  };
  const app = mount();
  const hosts = [
    placementSockets(mount(), 0, gated, changedPlacements),
    placementSockets(mount(), 0, gated, changedPlacements),
  ];
  const clients: WebSocket[] = [];
  try {
    await Promise.all(hosts.map((host) => once(host, 'listening')));
    const token = signProdBearerToken(
      {
        tenantId,
        actorId: String(admin.user.id),
        email: admin.user.email,
        roles: ['admin'],
        exp: Math.floor(Date.now() / 1000) + 120,
      },
      secret,
    );
    const headers = { authorization: 'Bearer ' + token, 'x-tenant-id': tenantId, 'content-type': 'application/json' };
    const { documentId } = await seedStudioEnvelope(tenantId, admin.user.id, 'R33-F03');
    const path = '/api/v2/documenso/auto-fields';
    const created = await app.request(path, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ documentId, ocrTokens: [] }),
    });
    expect(created.status).toBe(201);
    const { record } = await created.json();
    const open = (i: number) => {
      const address = hosts[i].address();
      if (!address || typeof address === 'string') {
        throw new Error('No listener');
      }
      const socket = new WebSocket('ws://127.0.0.1:' + address.port + '/v1/placements/' + record.id, { headers });
      clients.push(socket);
      return socket;
    };
    const receive = async (c: WebSocket, version: number) => {
      const [bytes, binary] = await once(c, 'message', { signal: AbortSignal.timeout(3000) });
      const frame = JSON.parse(bytes.toString());
      if (!binary || frame.type !== 'snapshot' || frame.record.id !== record.id || frame.record.version !== version) {
        throw new Error('Socket received an invalid snapshot at version ' + version);
      }
    };
    const update = (expectedVersion: number) => ({
      expectedVersion,
      deltas: [
        {
          fieldId: 'sig',
          operation: 'UPSERT',
          fieldType: 'SIGNATURE',
          recipientRole: 'SIGNER_1',
          page: 1,
          x: 0.1,
          y: 0.2,
          width: 0.2,
          height: 0.1,
          lamportClock: expectedVersion + 1,
        },
      ],
    });
    const a = open(0),
      b = open(1);
    await Promise.all([receive(a, 1), receive(b, 1)]);
    const rest = Promise.all([receive(a, 2), receive(b, 2)]);
    const response = await app.request(path + '/' + record.id, {
      method: 'PATCH',
      headers,
      body: JSON.stringify(update(1)),
    });
    expect(response.status).toBe(200);
    await rest;
    const sockets = Promise.all([receive(a, 3), receive(b, 3)]);
    a.send(Buffer.from(JSON.stringify({ type: 'delta', version: 1, update: update(2) })));
    await sockets;
    const restart = performance.now();
    const resumed = open(1);
    await receive(resumed, 3);
    const catchup = performance.now() - restart;
    const more = Array.from({ length: 47 }, (_, i) => open(i % 2));
    await Promise.all(more.map((c) => receive(c, 3)));
    expect(clients).toHaveLength(50);
    const timings: number[] = [];
    for (let version = 3; version < 33; version++) {
      const all = Promise.all(clients.map((c) => receive(c, version + 1)));
      const start = performance.now();
      const saved = await app.request(path + '/' + record.id, {
        method: 'PATCH',
        headers,
        body: JSON.stringify(update(version)),
      });
      expect(saved.status).toBe(200);
      await all;
      timings.push(performance.now() - start);
    }
    const p95 = timings.sort((a, b) => a - b)[Math.ceil(timings.length * 0.95) - 1];
    console.log('PostgreSQL REST write through two workers to all 50 peers, P95 ms', p95, 'reconnect ms', catchup);
    if (processEnvironment.GITHUB_STEP_SUMMARY) {
      appendFileSync(
        processEnvironment.GITHUB_STEP_SUMMARY,
        'REST write to all 50 clients on two workers with PostgreSQL. P95 ' +
          p95.toFixed(2) +
          ' ms. Reconnect ' +
          catchup.toFixed(2) +
          ' ms.\n',
      );
    }
    expect(catchup).toBeLessThan(250);
    expect(p95).toBeLessThan(45);
    const write = (expectedVersion: number, operation: string, clock: number, x: number) =>
      app.request(`${path}/${record.id}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          expectedVersion,
          deltas: [{ ...update(expectedVersion).deltas[0], operation, lamportClock: clock, x }],
        }),
      });
    const winners = Promise.all(clients.map((socket) => receive(socket, 34)));
    const competing = await Promise.all([write(33, 'UPSERT', 34, 0.5), write(33, 'UPSERT', 34, 0.7)]);
    expect(competing.map((item) => item.status).sort()).toEqual([200, 409]);
    await winners;

    const committed = async (version: number, operation: string, clock: number) => {
      const observed = Promise.all(clients.map((socket) => receive(socket, version + 1)));
      const result = await write(version, operation, clock, 0.1);
      expect(result.status).toBe(200);
      await observed;
      return (await result.json()).reconciliation;
    };
    const removed = await committed(34, 'DELETE', 40);
    expect(removed.deletedFieldIds).toEqual(['sig']);
    expect(await committed(35, 'UPSERT', 39)).toMatchObject({
      fields: [],
      deletedFieldIds: ['sig'],
      ignoredStaleDeltaCount: 1,
      snapshotChecksum: removed.snapshotChecksum,
    });
    expect(await committed(36, 'UPSERT', 41)).toMatchObject({
      fields: [{ fieldId: 'sig', lamportClock: 41 }],
      deletedFieldIds: [],
    });
    const denied = Promise.all(clients.map((c) => once(c, 'close', { signal: AbortSignal.timeout(3000) })));
    await prisma.user.update({ where: { id: admin.user.id }, data: { disabled: true } });
    await prisma.documensoCoreF03StateF03.update({ where: { id: record.id }, data: { version: { increment: 1 } } });
    for (const [code] of await denied) {
      expect(code).toBe(1008);
    }
  } finally {
    for (const socket of clients) {
      socket.terminate();
    }
    for (const host of hosts) {
      host.close();
    }
    await prisma.documensoCoreF03StateF03.deleteMany({ where: { tenant_id: tenantId } });
    await prisma.documensoProdUsageLedger.deleteMany({ where: { tenant_id: tenantId } });
    await prisma.$executeRaw`DELETE FROM documenso_prod_tenant_limits WHERE tenant_id=${tenantId}`;
    await admin.cleanup();
  }
}, 20000);
