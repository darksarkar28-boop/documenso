import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { env } from 'node:process';

// One pinned connection keeps the synthetic relation private. All writes to
// the query fixture explicitly target pg_temp, never the production table.
async function run() {
  const url = new URL(env.NEXT_PRIVATE_DATABASE_URL ?? '');
  assert(process.argv.includes('--disposable') && ['localhost', '127.0.0.1'].includes(url.hostname));
  url.searchParams.set('connection_limit', '1');
  env.NEXT_PRIVATE_DATABASE_URL = env.NEXT_PRIVATE_DIRECT_DATABASE_URL = url.href;
  const { prisma } = await import('@documenso/prisma');
  const { seedStudioAdmin, seedStudioEnvelope } = await import('../../core/prod-foundation/studio-fixtures');
  const { queryPlans } = await import('../../core/prod-batch-2/f06_query');
  const tenantId = randomUUID();
  const admin = await seedStudioAdmin(tenantId);
  try {
    const { documentId, templateId } = await seedStudioEnvelope(tenantId, admin.user.id, 'R33-F06');
    assert(templateId);
    const principal = {
      tenantId,
      actorId: String(admin.user.id),
      email: admin.user.email,
      authMethod: 'hmac_bearer' as const,
      roles: ['admin' as const],
    };
    const context = {
      principal,
      secret: randomBytes(48).toString('hex'),
      policy: {
        async bitmap() {
          return 3;
        },
      },
    };
    const input = { documentId, templateId, status: 'LOCKED', limit: 50 };
    const payload = JSON.stringify({
      documentId,
      templateId,
      evaluatedFields: Array.from({ length: 64 }, (_, i) => ({
        key: 'k' + i,
        value: i === 0 ? null : i,
        visible: i !== 0,
        operation: 'SUM',
      })),
      reciprocalRankScores: Array.from({ length: 64 }, (_, i) => ({ fieldKey: 'k' + i, rrfScore: i / 64 })),
    });
    // The same backend builds both indexes and serves every page. Keep
    // fixture creation within the measured memory budget as well.
    await prisma.$executeRaw`SET maintenance_work_mem='12MB'`;
    await prisma.$executeRaw`SET temp_buffers='4MB'`;
    await prisma.$executeRaw`CREATE TEMP TABLE documenso_core_f06_state_f06
      (id text,tenant_id text,status text,version int,deleted_at timestamp,payload_json jsonb)`;
    console.log('Loading 10,000,000 formula search rows into the private temporary table');
    await prisma.$executeRaw`INSERT INTO pg_temp.documenso_core_f06_state_f06
      SELECT lpad(n::text,8,'0'),CASE WHEN n%1000=0 THEN ${tenantId} ELSE (n%101)::text END,
        CASE WHEN n%3000=0 THEN 'PLANNED' ELSE 'LOCKED' END,1,NULL,
        CASE WHEN n%1000=0 THEN ${payload}::jsonb
          ELSE jsonb_build_object('documentId',(n%10001)::text,'templateId',(n%31)::text) END
      FROM generate_series(1,10000000) AS n`;
    await prisma.$executeRaw`CREATE INDEX f06_live_pair_cursor ON pg_temp.documenso_core_f06_state_f06
      (tenant_id,(payload_json->>'documentId'),(payload_json->>'templateId'),id) WHERE deleted_at IS NULL`;
    await prisma.$executeRaw`CREATE INDEX f06_live_pair_status_cursor ON pg_temp.documenso_core_f06_state_f06
      (tenant_id,(payload_json->>'documentId'),(payload_json->>'templateId'),status,id) WHERE deleted_at IS NULL`;
    await prisma.$executeRaw`ANALYZE pg_temp.documenso_core_f06_state_f06`;
    const [count] = await prisma.$queryRaw<
      { n: number }[]
    >`SELECT count(*)::integer AS n FROM pg_temp.documenso_core_f06_state_f06`;
    assert.equal(count.n, 10000000);
    const [backend] = await prisma.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    const times: number[] = [];
    let after: string | undefined;
    let last = '';
    for (let run = 0; run < 64; run++) {
      const start = performance.now();
      const page = await queryPlans({ ...input, after }, context);
      times.push(performance.now() - start);
      assert.equal(page.items.length, 50);
      assert(page.items[0].id > last);
      for (const item of page.items) {
        assert.equal(item.status, 'LOCKED');
        assert.equal(item.fields.length, 63);
        assert.equal(item.fields[0].key, 'k63');
      }
      last = page.items[49].id;
      assert(page.next);
      after = page.next;
    }
    const p95 = times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1];
    // Import only after Prisma has been pinned to this private temporary table.
    const { verifyFormulaTransports } = await import('./verify-formula-transports');
    const transportP95 = await verifyFormulaTransports(input, principal, context.secret);
    const concurrent = await Promise.all(Array.from({ length: 4 }, () => queryPlans(input, context)));
    for (const page of concurrent) {
      assert.equal(page.items.length, 50);
      assert.deepEqual(page, concurrent[0]);
    }
    const sort = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL work_mem='8MB'`;
      await tx.$executeRaw`SET LOCAL max_parallel_workers_per_gather=0`;
      return tx.$queryRaw`EXPLAIN (ANALYZE,BUFFERS, FORMAT JSON) SELECT n FROM generate_series(1,1000000) n ORDER BY n DESC`;
    });
    assert.match(JSON.stringify(sort), /"Sort Space Type":"Disk"/);
    await prisma.$executeRaw`UPDATE pg_temp.documenso_core_f06_state_f06
      SET payload_json=jsonb_set(payload_json,'{evaluatedFields}',jsonb_build_array(repeat('x',65537)))
      WHERE id='00001000'`;
    await assert.rejects(queryPlans(input, context), { status: 503 });
    // On the disposable Linux instance /proc/self belongs to the actual
    // PostgreSQL backend even when Docker uses a separate PID namespace.
    const [peak] = await prisma.$queryRaw<{ pid: number; kib: number | null }[]>`
      SELECT pg_backend_pid() AS pid,
        substring(pg_read_file('/proc/self/status',0,65536) FROM 'VmHWM:[[:blank:]]*([0-9]+)[[:blank:]]+kB')::int AS kib`;
    assert.equal(peak.pid, backend.pid, 'The temporary fixture must stay on one PostgreSQL backend');
    assert(peak.kib && peak.kib > 0, 'PostgreSQL VmHWM must be available');
    const nodeKiB = process.resourceUsage().maxRSS;
    const rss = nodeKiB / 1024;
    const combinedBytes = (nodeKiB + peak.kib) * 1024;
    const summary =
      'F06 query service on 10M rows. P95 ' +
      p95.toFixed(2) +
      ' ms across 64 signed-cursor pages of 50 rows. Node high-water RSS ' +
      rss.toFixed(1) +
      ' MiB. PostgreSQL backend high-water RSS ' +
      (peak.kib / 1024).toFixed(1) +
      ' MiB. Combined high-water bound ' +
      combinedBytes +
      ' bytes including four outstanding callers. Separate 8 MiB sort spilled to disk. Oversized projection rejected. ' +
      'P95 for 32 authenticated pages each over REST, GraphQL and Flight in ms: ' +
      transportP95.map((value) => value.toFixed(2)).join(', ');
    console.log(summary);
    if (env.GITHUB_STEP_SUMMARY) {
      appendFileSync(env.GITHUB_STEP_SUMMARY, summary + '\n');
    }
    assert(combinedBytes < 512_000_000, summary);
    assert(p95 < 120);
    assert(rss < 512);
    assert(rss * 1024 * 1024 < 512_000_000);
    for (const latency of transportP95) {
      assert(latency < 120, summary);
    }
  } finally {
    await admin.cleanup();
    await prisma.$disconnect();
  }
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
