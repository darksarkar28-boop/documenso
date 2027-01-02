import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createAdaptorServer } from '@hono/node-server';
import { PrismaClient } from '@prisma/client';
import { Hono } from 'hono';
import { afterAll, describe, expect, it } from 'vitest';

import { createLiveDocumensoAuthGuard } from '../../apps/remix/server/api/prod-auth-guard';
import { type Batch1PrismaClientLike, createBatch1PrismaRepositories } from '../prod-batch-1/prisma_repositories';
import { appendAuditTransition, computePayloadHash, verifyAuditChain } from '../prod-batch-1/shared_primitives';
import { signProdBearerToken } from './prod_auth_guard';
import { postgresTenantPolicy, protectProductionMutations } from './tenant-policy';

const db = new PrismaClient();
const store = createBatch1PrismaRepositories(db as unknown as Batch1PrismaClientLike).f01;
const tenantId = randomUUID();
const other = randomUUID();
const actorId = 'sender';
const signingSecret = randomBytes(32).toString('hex');

const request = () => {
  const requestHash = computePayloadHash({ action: 'submit' });
  const auditChain = appendAuditTransition([], {
    actorId,
    fromStatus: 'INIT',
    toStatus: 'READY',
    payloadHash: requestHash,
  });
  return {
    tenantId,
    actorId,
    idempotencyKey: randomUUID(),
    requestHash,
    status: 'READY',
    payloadJson: { auditChain },
    auditChecksum: auditChain[0].auditChecksum,
  };
};

const create = async () => {
  const input = request();
  const result = await store.createIdempotentWithLedger(input);
  if (result.outcome !== 'CREATED') {
    throw new Error('Unique request did not create state');
  }
  return { ...input, id: result.record.id };
};

afterAll(async () => {
  const where = { tenant_id: { in: [tenantId, other] } };
  await db.documensoCoreF01StateF01.deleteMany({ where });
  await db.documensoProdUsageLedger.deleteMany({ where });
  await db.$executeRaw`DELETE FROM documenso_prod_tenant_limits WHERE tenant_id IN (${tenantId},${other})`;
  await db.$disconnect();
});

describe('PostgreSQL foundation', () => {
  it('bills one of eight concurrent creates, isolates tenants and rejects key reuse with changed content', async () => {
    const input = request();
    const responses = await Promise.all(Array.from({ length: 8 }, () => store.createIdempotentWithLedger(input)));
    expect(responses.filter((r) => r.outcome === 'CREATED')).toHaveLength(1);
    expect(responses.filter((r) => r.outcome === 'REPLAYED')).toHaveLength(7);
    const rows = await store.listUsageLedger(tenantId);
    expect(rows.filter((row) => row.idempotency_key === input.idempotencyKey)).toHaveLength(1);
    expect(await store.findByIdForTenant(other, rows[0].resource_id)).toBeNull();
    expect(
      await store.createIdempotentWithLedger({ ...input, requestHash: computePayloadHash('changed') }),
    ).toMatchObject({ outcome: 'CONFLICT' });
    expect(await store.createIdempotentWithLedger({ ...input, tenantId: other })).toMatchObject({ outcome: 'CREATED' });
  });

  it('rolls back the state insert when usage exceeds the PostgreSQL integer range', async () => {
    const input = request();
    await expect(store.createIdempotentWithLedger({ ...input, unitsConsumed: 2 ** 32 })).rejects.toThrow();
    expect(await db.documensoCoreF01StateF01.count({ where: { idempotency_key: input.idempotencyKey } })).toBe(0);
    expect(await store.createIdempotentWithLedger(input)).toMatchObject({ outcome: 'CREATED' });
  });

  it('rejects a forged prefix, a concurrent loser and updates to a signed record', async () => {
    const row = await create();
    const chain = appendAuditTransition(row.payloadJson.auditChain, {
      actorId,
      fromStatus: 'READY',
      toStatus: 'SIGNED',
      payloadHash: computePayloadHash('approved'),
    });
    const update = {
      ...row,
      status: 'SIGNED',
      expectedVersion: 1,
      payloadJson: { auditChain: chain },
      auditChecksum: chain[1].auditChecksum,
    };
    const altered = structuredClone(update);
    altered.payloadJson.auditChain[0].actorId = 'different';
    expect(await store.updateWithOptimisticLock(altered)).toMatchObject({ reason: 'INVALID_AUDIT_CHAIN' });
    expect(await store.updateWithOptimisticLock({ ...update, tenantId: other })).toMatchObject({ reason: 'NOT_FOUND' });
    const outcomes = await Promise.all([
      store.updateWithOptimisticLock(update),
      store.updateWithOptimisticLock(update),
    ]);
    expect(outcomes.filter((result) => result.ok)).toHaveLength(1);
    expect(outcomes).toContainEqual({ ok: false, reason: 'VERSION_CONFLICT' });
    expect(await store.updateWithOptimisticLock({ ...update, expectedVersion: 2 })).toMatchObject({
      reason: 'TERMINAL_STATE',
    });
  });

  it('enforces authenticated If-Match deletion with a durable audit record and no replay of deleted data', async () => {
    const row = await create();
    const guard = createLiveDocumensoAuthGuard({ DOCUMENSO_PROD_SIGNING_SECRET: signingSecret });
    const app = new Hono();
    app.use('*', protectProductionMutations(guard, postgresTenantPolicy(db)));
    app.delete('/:id', async (c) => {
      const result = await store.softDeletePreservingLedger({ id: c.req.param('id'), tenantId });
      return c.json(result, result.deleted ? 200 : 404);
    });
    const token = signProdBearerToken(
      { tenantId, actorId, email: 'sender@example.org', roles: ['manager'], exp: Math.floor(Date.now() / 1000) + 60 },
      signingSecret,
    );
    const remove = (headers: Record<string, string>) => app.request(`/${row.id}`, { method: 'DELETE', headers });
    const authorization = `Bearer ${token}`;
    expect((await remove({})).status).toBe(401);
    expect((await remove({ authorization, 'x-tenant-id': other })).status).toBe(403);
    expect((await remove({ authorization })).status).toBe(428);
    expect((await remove({ authorization, 'If-Match': '"2"' })).status).toBe(409);
    expect((await remove({ authorization, 'If-Match': '"1"' })).status).toBe(200);
    expect(await store.findByIdForTenant(tenantId, row.id)).toBeNull();
    const deleted = await db.documensoCoreF01StateF01.findUniqueOrThrow({ where: { id: row.id } });
    expect(deleted).toMatchObject({ version: 2, status: 'DELETED' });
    const payload = deleted.payload_json as unknown as typeof row.payloadJson;
    expect(payload.auditChain).toHaveLength(2);
    expect(verifyAuditChain(payload.auditChain).valid).toBe(true);
    expect((await store.listUsageLedger(tenantId)).filter((r) => r.resource_id === row.id)).toHaveLength(1);
    expect(await store.createIdempotentWithLedger(row)).toMatchObject({ outcome: 'CONFLICT' });
  });

  it('bounds declared and streamed control data before the handler parses JSON', async () => {
    const guard = createLiveDocumensoAuthGuard({ DOCUMENSO_PROD_SIGNING_SECRET: signingSecret });
    const app = new Hono();
    app.use('*', protectProductionMutations(guard, postgresTenantPolicy(db)));
    let handled = 0;
    app.post('/', async (c) => {
      handled++;
      const value = await c.req.json<string>();
      return c.json({ bytes: Buffer.byteLength(value) });
    });
    app.delete('/', (c) => c.json({ deleted: true }));

    const token = signProdBearerToken(
      { tenantId, actorId, email: 'sender@example.org', roles: ['member'], exp: Math.floor(Date.now() / 1000) + 60 },
      signingSecret,
    );
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const limit = 1024 * 1024;
    const body = JSON.stringify('a'.repeat(limit - 2));
    const accepted = await app.request('/', { method: 'POST', headers, body });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ bytes: limit - 2 });

    const oversized = JSON.stringify('é'.repeat(limit / 2));
    for (const requestHeaders of [headers, { ...headers, 'content-length': String(Buffer.byteLength(oversized)) }]) {
      const result = await app.request('/', { method: 'POST', headers: requestHeaders, body: oversized });
      expect(result.status).toBe(413);
      expect(result.headers.get('cache-control')).toBe('no-store');
      expect(await result.json()).toMatchObject({ error: 'PAYLOAD_TOO_LARGE' });
    }
    expect(handled).toBe(1);

    // The Node adapter uses a lazy request wrapper, unlike Hono's in-process app.request().
    const server = createAdaptorServer({ fetch: app.fetch, overrideGlobalObjects: false });
    server.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Expected a local HTTP port');
      }
      const url = `http://127.0.0.1:${address.port}/`;
      const streamed = {
        method: 'POST',
        headers,
        body: new Blob([JSON.stringify('hello')]).stream(),
        duplex: 'half',
      };
      const result = await fetch(url, streamed);
      expect(result.status).toBe(200);
      expect(await result.json()).toEqual({ bytes: 5 });
      const manager = signProdBearerToken(
        { tenantId, actorId, email: 'sender@example.org', roles: ['manager'], exp: Math.floor(Date.now() / 1000) + 60 },
        signingSecret,
      );
      const deletion = await fetch(url, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${manager}`, 'if-match': '"1"' },
      });
      expect(deletion.status).toBe(200);
      expect(await deletion.json()).toEqual({ deleted: true });
    } finally {
      server.close();
      await once(server, 'close');
    }
  });

  it('debits exactly one shared bucket across competing admissions without charging blocked requests', async () => {
    const tenant = randomUUID();
    const policies = [postgresTenantPolicy(db, 8, 0.01), postgresTenantPolicy(db, 8, 0.01)];
    try {
      const burst = await Promise.all(Array.from({ length: 32 }, (_, i) => policies[i % 2].admit(tenant)));
      expect(
        burst
          .filter((r) => r.status === 200)
          .map((r) => r.remaining)
          .sort(),
      ).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
      expect(burst.filter((r) => r.status === 429)).toHaveLength(24);
      await Promise.all(Array.from({ length: 5 }, () => policies[0].recordFailure(tenant)));
      await db.$executeRaw`UPDATE documenso_prod_tenant_limits SET tokens=8 WHERE tenant_id=${tenant}`;
      expect((await policies[1].admit(tenant)).status).toBe(503);
      const [saved] = await db.$queryRaw<
        { tokens: number }[]
      >`SELECT tokens FROM documenso_prod_tenant_limits WHERE tenant_id=${tenant}`;
      expect(saved.tokens).toBe(8);
    } finally {
      await db.$executeRaw`DELETE FROM documenso_prod_tenant_limits WHERE tenant_id=${tenant}`;
    }
  });

  it('shares rate limits and failure windows across independent instances and recovers after expiry', async () => {
    const a = postgresTenantPolicy(db, 2, 0.01);
    const b = postgresTenantPolicy(db, 2, 0.01);
    const attempts = await Promise.all([a.admit(other), b.admit(other), a.admit(other)]);
    expect(attempts.map((v) => v.status).sort()).toEqual([200, 200, 429]);
    await Promise.all(Array.from({ length: 5 }, () => a.recordFailure(other)));
    expect((await b.admit(other)).status).toBe(503);
    expect((await b.admit(tenantId)).status).toBe(200);
    await db.$executeRaw`UPDATE documenso_prod_tenant_limits SET failures=ARRAY[clock_timestamp()-interval '1 minute'],refilled_at=clock_timestamp()-interval '5 minutes' WHERE tenant_id=${other}`;
    expect((await b.admit(other)).status).toBe(200);
  });
});
