import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { env } from 'node:process';
import { decryptAes256Gcm, encryptAes256Gcm } from '../../core/prod-batch-1/shared_primitives';
import { computeTenantShardPartition } from '../../core/prod-batch-4/f17_storage_partitions';

import { exerciseArchive } from './studio-s3';

const run = async () => {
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
        timeout: tool === 'psql' ? 180000 : 30000,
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
    // Include both sides of a year boundary. A shard number is local to a
    // month, so using only LIST(shard) would put different months together.
    const boundaries = ['2026-12', '2027-01', '2027-02', '2027-03'];
    const partitions = new Set<string>();
    const cases: { tenant: string; month: string; shard: number; leaf: string }[] = [];
    const sql = [
      'CREATE TABLE event_store (tenant_id text NOT NULL, occurred_on date NOT NULL, item integer NOT NULL, shard integer NOT NULL, detail jsonb NOT NULL, PRIMARY KEY(tenant_id,occurred_on,item,shard)) PARTITION BY RANGE(occurred_on);',
    ];
    for (const [index, month] of boundaries.slice(0, -1).entries()) {
      const parent = `events_${month.replace('-', '_')}`;
      const next = boundaries[index + 1];
      sql.push(
        `CREATE TABLE ${parent} PARTITION OF event_store FOR VALUES FROM ('${month}-01') TO ('${next}-01') PARTITION BY LIST(shard);`,
      );
      for (let i = 0; i < 8; i++) {
        const tenant = `drill_${i}`;
        const { shardIndex, partitionName } = computeTenantShardPartition(tenant, 16, month);
        assert(/^p_\d{4}_\d{2}_s\d{3}$/.test(partitionName));
        if (!partitions.has(partitionName)) {
          sql.push(`CREATE TABLE ${partitionName} PARTITION OF ${parent} FOR VALUES IN (${shardIndex});`);
          partitions.add(partitionName);
        }
        cases.push({ tenant, month, shard: shardIndex, leaf: partitionName });
        sql.push(
          `INSERT INTO event_store SELECT '${tenant}', CASE WHEN n<=64 THEN DATE '${month}-01' ELSE DATE '${next}-01'-1 END, n,${shardIndex},jsonb_build_object('ordinal',n,'period','${month}') FROM generate_series(1,128) n;`,
        );
      }
    }
    query(source, sql.join('\n'));
    const select =
      'SELECT tenant_id,occurred_on,item,shard,tableoid::regclass,detail FROM event_store ORDER BY tenant_id,occurred_on,item;';
    const original = query(source, select);
    assert.equal(original.split('\n').length, cases.length * 128);
    const checkRouting = (database: string) => {
      const queries = cases.map(
        ({ tenant, month, shard }) =>
          `SELECT tableoid::regclass,count(*),count(DISTINCT occurred_on) FROM event_store WHERE tenant_id='${tenant}' AND occurred_on>=DATE '${month}-01' AND occurred_on< (DATE '${month}-01'+INTERVAL '1 month')::date AND shard=${shard} GROUP BY tableoid;`,
      );
      assert.deepEqual(
        query(database, queries.join('\n')).split('\n'),
        cases.map(({ leaf }) => `${leaf}|128|2`),
      );
      const indexes = query(
        database,
        "SELECT count(*) FROM pg_partition_tree('event_store') t JOIN pg_index i ON i.indrelid=t.relid WHERE t.isleaf AND i.indisprimary AND i.indisvalid;",
      );
      assert.equal(Number(indexes), partitions.size);
      // Check that a point query visits exactly the expected physical table.
      const { tenant, month, shard, leaf } = cases[8];
      const plan = JSON.parse(
        query(
          database,
          `EXPLAIN (ANALYZE, FORMAT JSON) SELECT detail FROM event_store WHERE tenant_id='${tenant}' AND occurred_on=DATE '${month}-01' AND shard=${shard} AND item=1;`,
        ),
      )[0].Plan;
      assert.equal(plan['Relation Name'], leaf);
      assert.equal(plan['Actual Rows'], 1);
    };
    checkRouting(source);
    const started = performance.now();
    const dump = invoke('pg_dump', source, ['--format=custom', '--no-owner', '--no-privileges']);
    const key = randomBytes(32).toString('hex');
    const encrypted = encryptAes256Gcm(dump.toString('base64'), key);
    const restoredBytes = await exerciseArchive(Buffer.from(JSON.stringify(encrypted)));
    const archive = JSON.parse(restoredBytes.toString('utf8')) as typeof encrypted;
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
    checkRouting(restored);
    const recoveryMs = Math.round(performance.now() - restoreStart);
    // Grow the restored catalog only after the digest and routing checks.
    const total = container || env.STUDIO_RECOVERY_SCALE === 'full' ? 50_000_000 : 240_000;
    const size = Math.floor(total / cases.length);
    const probes: string[] = [];
    for (const [index, { tenant, month, shard }] of cases.entries()) {
      const end = size + Number(index < total % cases.length);
      query(
        restored,
        `INSERT INTO event_store
      SELECT '${tenant}',DATE '${month}-01',n,${shard},jsonb_build_object('ordinal',n)
      FROM generate_series(129,${end}) n;`,
      );
      for (let j = 0; j < 10; j++) {
        const item = 129 + ((index * 3571 + j * 198733) % (end - 128));
        probes.push(`EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) SELECT detail FROM event_store
          WHERE tenant_id='${tenant}' AND occurred_on=DATE '${month}-01' AND shard=${shard} AND item=${item};`);
      }
    }
    assert.equal(Number(query(restored, 'ANALYZE event_store; SELECT count(*) FROM event_store;')), total);
    const plans = query(restored, probes.join('\n\\echo NEXT_PLAN\n')).split('NEXT_PLAN');
    assert.equal(plans.length, probes.length);
    const durations = plans
      .map((raw, i) => {
        const [result] = JSON.parse(raw);
        const plan = result.Plan;
        assert.equal(plan['Relation Name'], cases[Math.floor(i / 10)].leaf);
        assert.match(plan['Node Type'], /^Index (Only )?Scan$/);
        assert.equal(plan['Actual Rows'], 1);
        const duration = Number(result['Planning Time']) + Number(result['Execution Time']);
        assert(Number.isFinite(duration) && duration >= 0);
        return duration;
      })
      .sort((a, b) => a - b);
    const p95 = durations[Math.ceil(durations.length * 0.95) - 1];
    const scale = `Indexed point reads on ${total} rows across the restored partitions took ${p95.toFixed(3)} ms P95 over ${durations.length} distinct probes. Includes PostgreSQL planning and execution, excludes client transport.\n`;
    console.log(scale);
    if (env.GITHUB_STEP_SUMMARY) {
      appendFileSync(env.GITHUB_STEP_SUMMARY, scale);
    }
    assert(p95 < 90, 'Indexed point read P95 must stay below 90 ms');
    const summary = `### Studio storage recovery\n\nRestored ${cases.length * 128} synthetic rows for 8 tenants in 3 monthly partitions and ${partitions.size} shard partitions. Verified boundary dates, primary indexes and point-query partition pruning before and after restore. Backup took ${backupMs} ms and restore with verification took ${recoveryMs} ms. The full row digest matched. A damaged authentication tag was rejected and a post-snapshot update was excluded. The encrypted dump passed an S3 SDK loopback PUT, owner and KMS metadata verification and a version-pinned GET. Local recovery rejects wrong-key, access-denied, replaced, unlocked and corrupted objects.\n`;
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
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
