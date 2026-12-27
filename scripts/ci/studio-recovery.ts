import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { env } from 'node:process';
import { decryptAes256Gcm, encryptAes256Gcm } from '../../core/prod-batch-1/shared_primitives';
import { computeTenantShardPartition } from '../../core/prod-batch-4/f17_storage_partitions';

const run = () => {
  if (process.argv[2] !== '--disposable') {
    throw new Error('Use the disposable CI database only');
  }
  const target = new URL(env.NEXT_PRIVATE_DATABASE_URL ?? '');
  assert(
    ['127.0.0.1', 'localhost'].includes(target.hostname) && target.username === 'documenso' && target.port === '54320',
  );
  const container = process.argv[3];
  if (container) {
    assert(/^[a-f0-9]{12,64}$/.test(container) && env.GITHUB_ACTIONS === 'true');
  }
  const local = {
    PATH: env.PATH,
    PGHOST: '127.0.0.1',
    PGPORT: '54320',
    PGUSER: 'documenso',
    PGPASSWORD: decodeURIComponent(target.password),
    PGCONNECT_TIMEOUT: '5',
  };
  // The application augments ProcessEnv with required secrets. Keep them out
  // of command-line tools that only need PostgreSQL or Docker configuration.
  const childEnv: Record<string, string | undefined> = container ? { PATH: env.PATH, HOME: env.HOME } : local;
  const invoke = (
    tool: 'psql' | 'pg_dump' | 'pg_restore',
    database: string,
    args: string[],
    input?: string | Buffer,
  ) => {
    const options = ['-U', 'documenso', '-d', database, ...args];
    return execFileSync(
      container ? 'docker' : tool,
      container ? ['exec', '-i', container, tool, ...options] : options,
      {
        input,
        timeout: 30000,
        maxBuffer: 16 * 1024 * 1024,
        env: childEnv as NodeJS.ProcessEnv,
      },
    );
  };
  const query = (database: string, sql: string) =>
    invoke('psql', database, ['-X', '-qAt', '-v', 'ON_ERROR_STOP=1'], sql).toString().trim();
  const digest = (source: string | Buffer) => createHash('sha256').update(source).digest('hex');
  const nonce = randomBytes(12).toString('hex');
  const source = `studio_origin_${nonce}`;
  const restored = `studio_recovery_${nonce}`;
  const created: string[] = [];
  try {
    for (const database of [source, restored]) {
      query('postgres', `CREATE DATABASE ${database} TEMPLATE template0;`);
      created.push(database);
    }
    const month = '2027-01';
    const partitions = new Set<string>();
    const sql = [
      `CREATE TABLE event_store (tenant_id text NOT NULL, item integer NOT NULL, shard integer NOT NULL, detail jsonb NOT NULL, PRIMARY KEY(tenant_id,item,shard)) PARTITION BY LIST(shard);`,
    ];
    for (let i = 0; i < 8; i++) {
      const tenant = `drill_${i}`;
      const { shardIndex, partitionName } = computeTenantShardPartition(tenant, 16, month);
      assert(/^p_\d{4}_\d{2}_s\d{3}$/.test(partitionName));
      if (!partitions.has(partitionName)) {
        sql.push(`CREATE TABLE ${partitionName} PARTITION OF event_store FOR VALUES IN (${shardIndex});`);
        partitions.add(partitionName);
      }
      sql.push(
        `INSERT INTO event_store SELECT '${tenant}',n,${shardIndex},jsonb_build_object('ordinal',n,'period','${month}') FROM generate_series(1,128) n;`,
      );
    }
    query(source, sql.join('\n'));
    const select = 'SELECT tenant_id,item,shard,tableoid::regclass,detail FROM event_store ORDER BY tenant_id,item;';
    const original = query(source, select);
    assert.equal(original.split('\n').length, 1024);
    const started = performance.now();
    const dump = invoke('pg_dump', source, ['--format=custom', '--no-owner', '--no-privileges']);
    const key = randomBytes(32).toString('hex');
    const archive = encryptAes256Gcm(dump.toString('base64'), key);
    const checksum = digest(dump);
    const backupMs = Math.round(performance.now() - started);
    // A later commit must not appear in a snapshot taken before it.
    query(source, "UPDATE event_store SET detail='{}'::jsonb WHERE item=1;");
    assert.notEqual(digest(query(source, select)), digest(original));
    const changedTag = (archive.authTagHex.startsWith('0') ? '1' : '0') + archive.authTagHex.slice(1);
    assert.throws(() => decryptAes256Gcm({ ...archive, authTagHex: changedTag }, key));
    const restoreStart = performance.now();
    const verified = Buffer.from(decryptAes256Gcm(archive, key), 'base64');
    assert.equal(digest(verified), checksum);
    invoke(
      'pg_restore',
      restored,
      ['--exit-on-error', '--single-transaction', '--no-owner', '--no-privileges'],
      verified,
    );
    assert.equal(digest(query(restored, select)), digest(original));
    const restoredPartitions = query(restored, "SELECT count(*) FROM pg_partition_tree('event_store') WHERE isleaf;");
    assert.equal(Number(restoredPartitions), partitions.size);
    const recoveryMs = Math.round(performance.now() - restoreStart);
    const summary = `### Studio storage recovery\n\nRestored 1,024 synthetic rows for 8 tenants across ${partitions.size} partitions. Backup took ${backupMs} ms and restore with verification took ${recoveryMs} ms. The full row digest matched. A damaged authentication tag was rejected and a post-snapshot update was excluded. This drill covers local snapshot recovery only.\n`;
    console.log(summary);
    if (env.GITHUB_STEP_SUMMARY) {
      appendFileSync(env.GITHUB_STEP_SUMMARY, summary);
    }
  } finally {
    // Only databases created by this process can enter this list.
    for (const database of created.reverse()) {
      query('postgres', `DROP DATABASE ${database};`);
    }
  }
};
run();
