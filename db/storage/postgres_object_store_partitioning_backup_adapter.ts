import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { prisma } from '@documenso/prisma';
import { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { computeTenantShardPartition, f17CreateSchema } from '../../core/prod-batch-4/f17_storage_partitions';
import type { CatalogTarget } from '../../core/prod-batch-4/f17_store';

function coordinates(target: CatalogTarget) {
  const { tableName, shardCount, timeBucketIsoMonth: month } = f17CreateSchema.parse(target.partition);
  if (tableName !== 'documenso_prod_usage_ledger') {
    throw new Error('Unsupported ledger catalog');
  }
  const { shardIndex } = computeTenantShardPartition(target.tenantId, shardCount, month);
  const from = new Date(month + '-01T00:00:00.000Z');
  const until = new Date(from);
  until.setUTCMonth(until.getUTCMonth() + 1);
  const header = JSON.stringify({
    format: 'ledger-v1',
    tenant: target.tenantId,
    id: target.id,
    month,
    shardCount,
    shardIndex,
  });
  return { from, until, shardIndex, header };
}

// A tenant filter and month are mandatory. The caller never supplies SQL or a table name.
export async function snapshotLedger(target: CatalogTarget, file: string) {
  const { from, until, header } = coordinates(target);
  const handle = await open(file, 'wx', 0o600);
  let complete = false;
  try {
    await handle.writeFile(header + '\n');
    const count = await prisma.$transaction(
      async (tx) => {
        let last: string | undefined;
        let total = 0;
        for (;;) {
          const rows = await tx.documensoProdUsageLedger.findMany({
            where: {
              tenant_id: target.tenantId,
              created_at: { gte: from, lt: until },
              ...(last ? { id: { gt: last } } : {}),
            },
            orderBy: { id: 'asc' },
            take: 500,
          });
          if (!rows.length) {
            break;
          }
          await handle.writeFile(rows.map((row) => JSON.stringify(row) + '\n').join(''));
          total += rows.length;
          last = rows.at(-1)?.id;
          if (rows.length < 500) {
            break;
          }
        }
        return total;
      },
      { isolationLevel: 'RepeatableRead', timeout: 600000 },
    );
    await handle.writeFile(JSON.stringify({ count }) + '\n');
    await handle.sync();
    complete = true;
    return count;
  } finally {
    await handle.close();
    if (!complete) {
      await unlink(file);
    }
  }
}

const entry = z
  .object({
    id: z.string().min(1),
    tenant_id: z.string(),
    feature_code: z.string(),
    resource_id: z.string(),
    actor_id: z.string(),
    units_consumed: z.number().int(),
    idempotency_key: z.string(),
    created_at: z.string().datetime(),
  })
  .strict();
type Entry = z.infer<typeof entry>;

// Only recover a verified archive into a new schema on an explicitly named
// recovery database. Never overwrite or merge records on the serving database.
export async function restoreLedger(target: CatalogTarget, file: string, checksum: string, destination: string) {
  const { from, until, shardIndex, header } = coordinates(target);
  const url = new URL(destination);
  if (!['postgresql:', 'postgres:'].includes(url.protocol) || !/^\/documenso_recovery_[a-z0-9_]+$/.test(url.pathname)) {
    throw new Error('An isolated recovery database is required');
  }
  const [source] = await prisma.$queryRaw<{ db: string }[]>`SELECT current_database() AS db`;
  const restored = new PrismaClient({ datasourceUrl: destination });
  try {
    return await restored.$transaction(
      async (tx) => {
        const [current] = await tx.$queryRaw<{ db: string }[]>`SELECT current_database() AS db`;
        if (current.db === source.db || current.db !== url.pathname.slice(1)) {
          throw new Error('Unsafe restore target');
        }
        await tx.$executeRaw`CREATE SCHEMA f17_restored`;
        await tx.$executeRaw`CREATE TABLE f17_restored.ledger(
        id text NOT NULL,tenant_id text NOT NULL,feature_code text NOT NULL,resource_id text NOT NULL,
        actor_id text NOT NULL,units_consumed integer NOT NULL,idempotency_key text NOT NULL,
        created_at timestamp(3) NOT NULL,shard integer NOT NULL,
        PRIMARY KEY(tenant_id,created_at,id,shard)
      ) PARTITION BY RANGE(created_at)`;
        await tx.$queryRaw`SELECT set_config('studio.month_start',${from.toISOString().slice(0, 10)},true),
        set_config('studio.month_end',${until.toISOString().slice(0, 10)},true),
        set_config('studio.shard',${String(shardIndex)},true)`;
        await tx.$executeRaw`DO $body$
      BEGIN
        EXECUTE format('CREATE TABLE f17_restored.ledger_month PARTITION OF f17_restored.ledger FOR VALUES FROM (%L) TO (%L) PARTITION BY LIST(shard)',
          current_setting('studio.month_start')::date,current_setting('studio.month_end')::date);
        EXECUTE format('CREATE TABLE f17_restored.ledger_leaf PARTITION OF f17_restored.ledger_month FOR VALUES IN (%s)',current_setting('studio.shard')::integer);
      END $body$`;
        const insert = async (rows: Entry[]) => {
          if (!rows.length) {
            return;
          }
          const inserted = await tx.$executeRaw`INSERT INTO f17_restored.ledger
          SELECT id,tenant_id,feature_code,resource_id,actor_id,units_consumed,idempotency_key,created_at,${shardIndex}::integer
          FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
          AS r(id text,tenant_id text,feature_code text,resource_id text,actor_id text,units_consumed integer,idempotency_key text,created_at timestamp)`;
          if (inserted !== rows.length) {
            throw new Error('Row count mismatch');
          }
        };
        let first = true;
        let expected: number | undefined;
        let count = 0;
        const hash = createHash('sha256');
        const rows: Entry[] = [];
        const input = createReadStream(file);
        input.on('data', (chunk) => hash.update(chunk));
        try {
          for await (const line of createInterface({ input, crlfDelay: Infinity })) {
            if (first) {
              first = false;
              if (line !== header) {
                throw new Error('Mismatched ledger scope');
              }
              continue;
            }
            if (expected !== undefined) {
              throw new Error('Trailing ledger data');
            }
            const value = JSON.parse(line);
            if (typeof value?.count === 'number') {
              expected = value.count;
              continue;
            }
            const row = entry.parse(value);
            const at = new Date(row.created_at);
            if (row.tenant_id !== target.tenantId || !(at >= from && at < until)) {
              throw new Error('Foreign ledger row');
            }
            rows.push(row);
            count++;
            if (rows.length === 500) {
              await insert(rows.splice(0));
            }
          }
        } finally {
          input.destroy();
        }
        if (expected !== count || hash.digest('hex') !== checksum) {
          throw new Error('Incomplete or damaged snapshot');
        }
        await insert(rows);
        const [result] = await tx.$queryRaw<
          { n: bigint }[]
        >`SELECT count(*) AS n FROM f17_restored.ledger WHERE tenant_id=${target.tenantId} AND shard=${shardIndex}`;
        if (result.n !== BigInt(count)) {
          throw new Error('Restore reconciliation failed');
        }
        return count;
      },
      { timeout: 600000 },
    );
  } finally {
    await restored.$disconnect();
  }
}
