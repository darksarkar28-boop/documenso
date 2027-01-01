import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { prisma } from '@documenso/prisma';
import { expect, it } from 'vitest';
import { policyReceiver, replayPolicyChanges } from '../f09_outbox';

it('commits notifications atomically, signs retries and replays versions in order', async () => {
  const tenant = randomUUID(),
    id = randomUUID(),
    key = randomBytes(32).toString('hex');
  expect(() => policyReceiver('http://example.org', key)).toThrow();
  expect(() => policyReceiver('https://example.org', 'short')).toThrow();
  const received: { id: string; version: number; signed: boolean }[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
    }
    const data = JSON.parse(body);
    const signed =
      createHmac('sha256', key)
        .update(req.headers['x-r33-timestamp'] + '.' + body)
        .digest('hex') === req.headers['x-r33-signature'];
    received.push({
      id: String(req.headers['idempotency-key']),
      version: data.data.version,
      signed: signed && data.id === req.headers['idempotency-key'] && data.data.tenantId === tenant,
    });
    res.writeHead(received.length === 1 ? 503 : 204).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw Error();
  }
  const receiver = policyReceiver('http://127.0.0.1:' + address.port, key);
  const data = {
    id,
    tenant_id: tenant,
    idempotency_key: id,
    status: 'PENDING',
    request_hash: 'req',
    payload_json: {},
    audit_checksum: 'sum',
  };
  try {
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.documensoReliabilityIncidentsF09.create({ data });
        throw Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await replayPolicyChanges(receiver, 1, tenant)).toEqual({ sent: 0, retried: 0 });
    await prisma.documensoReliabilityIncidentsF09.create({ data });
    await prisma.documensoReliabilityIncidentsF09.update({ where: { id }, data: { version: 2, status: 'REVOKED' } });
    expect(await replayPolicyChanges(receiver, 2, tenant)).toEqual({ sent: 0, retried: 1 });
    await prisma.$executeRaw`UPDATE documenso_f09_outbox SET due_at=now() WHERE tenant_id=${tenant}`;
    expect(await replayPolicyChanges(receiver, 3, tenant)).toEqual({ sent: 2, retried: 0 });
    expect(received.map((x) => x.version)).toEqual([1, 1, 2]);
    expect(received[0].id).toBe(received[1].id);
    expect(received.every((x) => x.signed)).toBe(true);
  } finally {
    server.close();
    await prisma.documensoReliabilityIncidentsF09.deleteMany({ where: { tenant_id: tenant } });
    await prisma.$executeRaw`DELETE FROM documenso_f09_outbox WHERE tenant_id=${tenant}`;
  }
});
