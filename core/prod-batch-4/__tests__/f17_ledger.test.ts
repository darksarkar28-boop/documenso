import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prisma } from '@documenso/prisma';
import { PrismaClient } from '@prisma/client';
import { expect, it } from 'vitest';
import { restoreLedger, snapshotLedger } from '../../../db/storage/postgres_object_store_partitioning_backup_adapter';

it('round trips one tenant month through an isolated partitioned usage ledger and rejects corrupt receipts', async () => {
  const url = new URL(process.env.NEXT_PRIVATE_DATABASE_URL ?? '');
  if (!['localhost', '127.0.0.1'].includes(url.hostname)) {
    throw new Error('Disposable PostgreSQL only');
  }
  const tenantId = randomUUID(),
    foreign = randomUUID();
  const target = {
    tenantId,
    id: randomUUID(),
    partition: {
      tableName: 'documenso_prod_usage_ledger',
      objectStoreBucket: 'studio-archive',
      timeBucketIsoMonth: '2026-12',
    },
  };
  const dir = await mkdtemp(join(tmpdir(), 'ledger-test-'));
  const file = join(dir, 'usage.dump');
  let created = false;
  url.pathname = '/documenso_recovery_f17_test';
  const reader = new PrismaClient({ datasourceUrl: url.href });
  try {
    await prisma.$executeRaw`CREATE DATABASE documenso_recovery_f17_test TEMPLATE template0`;
    created = true;
    const rows = Array.from({ length: 505 }, (_, i) => ({
      id: randomUUID(),
      tenant_id: i === 502 ? foreign : tenantId,
      actor_id: String(i),
      feature_code: 'R33-F17',
      resource_id: randomUUID(),
      units_consumed: i + 1,
      idempotency_key: randomUUID(),
      created_at: new Date(
        i === 503 ? '2027-01-01T00:00:00Z' : i === 504 ? '2026-11-30T23:59:59Z' : '2026-12-31T23:59:59.999Z',
      ),
    }));
    await prisma.documensoProdUsageLedger.createMany({ data: rows });
    expect(await snapshotLedger(target, file)).toBe(502);
    await expect(snapshotLedger(target, file)).rejects.toMatchObject({ code: 'EEXIST' });
    const bytes = await readFile(file);
    expect(bytes.toString()).not.toContain(foreign);
    const digest = createHash('sha256').update(bytes).digest('hex');
    await expect(restoreLedger(target, file, digest, 'postgres://localhost/production')).rejects.toThrow('isolated');
    await expect(restoreLedger({ ...target, tenantId: foreign }, file, digest, url.href)).rejects.toThrow('scope');
    await expect(restoreLedger(target, file, '0'.repeat(64), url.href)).rejects.toThrow('damaged');
    expect(await restoreLedger(target, file, digest, url.href)).toBe(502);
    const recovered =
      await reader.$queryRaw`SELECT id,tenant_id,actor_id,feature_code,resource_id,units_consumed,idempotency_key,created_at FROM f17_restored.ledger ORDER BY id COLLATE "C"`;
    expect(recovered).toEqual(rows.slice(0, 502).sort((a, b) => (a.id < b.id ? -1 : 1)));
    const [result] = await reader.$queryRaw<
      { n: number }[]
    >`SELECT count(*)::integer AS n FROM pg_indexes WHERE schemaname='f17_restored' AND tablename='ledger_leaf'`;
    expect(result.n).toBeGreaterThan(0);
    await expect(restoreLedger(target, file, digest, url.href)).rejects.toThrow();
  } finally {
    await reader.$disconnect();
    if (created) {
      await prisma.$executeRaw`DROP DATABASE documenso_recovery_f17_test`;
    }
    await prisma.documensoProdUsageLedger.deleteMany({ where: { tenant_id: { in: [tenantId, foreign] } } });
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
