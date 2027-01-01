import { randomUUID } from 'node:crypto';
import { prisma } from '@documenso/prisma';
import { afterAll, expect, it } from 'vitest';
import { appendAuditTransition, computePayloadHash } from '../../prod-batch-1/shared_primitives';
import { insertDelivery } from '../f13_enqueue';
import { type Batch3PrismaClientLike, createBatch3PrismaRepositories } from '../prisma_repositories';

const store = createBatch3PrismaRepositories(prisma as unknown as Batch3PrismaClientLike, insertDelivery(prisma)).f13;
const tenantId = randomUUID();
const other = randomUUID();
const inputFor = () => {
  const actorId = 'issuer';
  const requestHash = computePayloadHash({ event: 'invoice.created' });
  const status = 'ENQUEUED';
  const auditChain = appendAuditTransition([], {
    actorId,
    fromStatus: 'INIT',
    toStatus: status,
    payloadHash: requestHash,
  });
  return {
    tenantId,
    actorId,
    idempotencyKey: randomUUID(),
    requestHash,
    status,
    payloadJson: { auditChain },
    auditChecksum: auditChain[0].auditChecksum,
  };
};

afterAll(async () => {
  const where = { tenant_id: { in: [tenantId, other] } };
  await prisma.documensoCloudeventsOutboxF13.deleteMany({ where });
  await prisma.documensoProdUsageLedger.deleteMany({ where });
  await prisma.$disconnect();
});

it('enqueues and bills once under concurrent retries, scoped to the tenant', async () => {
  const input = inputFor();
  const responses = await Promise.all(Array.from({ length: 8 }, () => store.createIdempotentWithLedger(input)));
  expect(responses.filter((r) => r.outcome === 'CREATED')).toHaveLength(1);
  expect(responses.filter((r) => r.outcome === 'REPLAYED')).toHaveLength(7);
  const rows = await store.listUsageLedger(tenantId);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ feature_code: 'R33-F13', idempotency_key: input.idempotencyKey, units_consumed: 1 });
  for (const response of responses) {
    expect(response).toMatchObject({ record: { id: rows[0].resource_id, status: input.status } });
  }
  expect(await store.findByIdForTenant(other, rows[0].resource_id)).toBeNull();
  expect(
    await store.createIdempotentWithLedger({ ...input, requestHash: computePayloadHash('different') }),
  ).toMatchObject({ outcome: 'CONFLICT' });
  expect(await store.createIdempotentWithLedger({ ...input, tenantId: other })).toMatchObject({ outcome: 'CREATED' });
});

it('rejects invalid audit data and rolls back the outbox if the ledger insert fails', async () => {
  const input = inputFor();
  await expect(store.createIdempotentWithLedger({ ...input, auditChecksum: 'invalid' })).rejects.toThrow(
    'Invalid creation audit record',
  );
  await expect(store.createIdempotentWithLedger({ ...input, unitsConsumed: 2 ** 32 })).rejects.toThrow();
  const where = { tenant_id: tenantId, idempotency_key: input.idempotencyKey };
  expect(await prisma.documensoCloudeventsOutboxF13.count({ where })).toBe(0);
  expect(await prisma.documensoProdUsageLedger.count({ where })).toBe(0);
  expect(await store.createIdempotentWithLedger(input)).toMatchObject({ outcome: 'CREATED' });
});
