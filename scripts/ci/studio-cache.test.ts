import { randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { env as processEnvironment } from 'node:process';
import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';
import Redis from 'ioredis';
import { expect, it } from 'vitest';
import { createLiveDocumensoAuthGuard } from '../../apps/remix/server/api/prod-auth-guard';
import { createIsolatedF21App } from '../../apps/remix/server/api/prod-batch-5/f21-mount';
import type { FeatureStateRow } from '../../core/prod-batch-1/prisma_repositories';
import { BenchmarkCache, benchmarkKey } from '../../core/prod-batch-5/f21_cache';
import { singleflight } from '../../core/prod-batch-5/f21_edge_caching';
import type { Batch5PrismaClientLike } from '../../core/prod-batch-5/prisma_repositories';
import { tenantFeatureGuard } from '../../core/prod-foundation/feature-access';
import { signProdBearerToken } from '../../core/prod-foundation/prod_auth_guard';
import { postgresTenantPolicy, protectProductionMutations } from '../../core/prod-foundation/tenant-policy';

it('keeps cache reads tenant and version scoped across replicas, purges and Redis outages', async () => {
  const database = new URL(process.env.NEXT_PRIVATE_DATABASE_URL ?? '');
  if (!['127.0.0.1', 'localhost'].includes(database.hostname)) {
    throw new Error('Use disposable local PostgreSQL');
  }
  const redis = new Redis(16379, '127.0.0.1', {
    maxRetriesPerRequest: 1,
    connectTimeout: 500,
    retryStrategy: () => null,
  });
  const tenant = randomUUID();
  const other = randomUUID();
  const encryptionKey = randomBytes(32).toString('hex');
  const secret = randomBytes(48).toString('hex');
  const env = {
    DOCUMENSO_PROD_FEATURES: 'R33-F21',
    DOCUMENSO_PROD_TENANTS_R33_F21: `${tenant},${other}`,
    DOCUMENSO_PROD_SIGNING_SECRET: secret,
  };
  const credentials = (tenantId: string) => {
    const token = signProdBearerToken(
      {
        tenantId,
        actorId: '46',
        roles: ['admin'],
        email: 'admin@example.org',
        exp: Math.floor(Date.now() / 1000) + 180,
      },
      secret,
    );
    return { authorization: `Bearer ${token}`, 'x-tenant-id': tenantId, 'content-type': 'application/json' };
  };
  const headers = credentials(tenant);
  const first = new BenchmarkCache(redis, encryptionKey);
  const second = new BenchmarkCache(redis, encryptionKey);
  const app = new Hono();
  const guard = createLiveDocumensoAuthGuard(env);
  app.use('*', protectProductionMutations(guard, postgresTenantPolicy(prisma)));
  app.route(
    '/',
    createIsolatedF21App({
      authGuard: tenantFeatureGuard(guard, 'R33-F21', env),
      prismaClient: prisma as unknown as Batch5PrismaClientLike,
      cache: first,
      getSigningSecret: () => secret,
    }),
  );
  const path = '/documenso/edge-caching';
  const alias = '/documenso/edge-caching-streaming-latency-optimization';
  let redisKey = '';
  try {
    expect(await redis.ping()).toBe('PONG');
    const create = await app.request(path, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': randomUUID() },
      body: JSON.stringify({
        routePattern: '/reports/private-latency',
        cacheTier: 'REDIS_LRU',
        ttlSeconds: 60,
        baselineP95Ms: 100,
        observedP95Ms: 95,
      }),
    });
    expect(create.status).toBe(201);
    const {
      record: { id },
    } = await create.json();
    redisKey = benchmarkKey(tenant, id);
    const url = `${alias}/${id}`;
    expect((await app.request(url, { headers })).status).toBe(200);
    const packet = await redis.get(redisKey);
    expect(packet).toBeTruthy();
    expect(packet).not.toContain(tenant);
    expect(packet).not.toContain('private-latency');
    expect(await redis.ttl(redisKey)).toBeGreaterThan(0);
    expect((await app.request(url, { headers: credentials(other) })).status).toBe(404);
    let fullReads = 0;
    const load = async (): Promise<FeatureStateRow | null> => {
      fullReads++;
      return await prisma.documensoPerfBenchmarkRunsF21.findFirst({
        where: { id, tenant_id: tenant, deleted_at: null },
      });
    };
    expect(await second.read(tenant, id, load)).toMatchObject({ id, version: 1 });
    expect(fullReads).toBe(0);
    await redis.set(redisKey, 'corrupt', 'EX', 60);
    expect(await new BenchmarkCache(redis, encryptionKey).read(tenant, id, load)).toMatchObject({ id, version: 1 });
    expect(fullReads).toBe(1);

    const grouped = singleflight<FeatureStateRow | null>();
    const groupedRead = () => grouped(redisKey, () => second.read(tenant, id, load));
    const round = async (read: typeof load) =>
      Promise.all(
        Array.from({ length: 16 }, async () => {
          const start = performance.now();
          const row = await read();
          const elapsed = performance.now() - start;
          expect(row?.id).toBe(id);
          return elapsed;
        }),
      );
    // Warm both modes before timing. Alternate the first mode in each pair.
    await round(load);
    await round(groupedRead);
    const directSamples: number[] = [];
    const groupedSamples: number[] = [];
    for (let i = 0; i < 100; i++) {
      if (i % 2 === 0) {
        directSamples.push(...(await round(load)));
      }
      groupedSamples.push(...(await round(groupedRead)));
      if (i % 2 !== 0) {
        directSamples.push(...(await round(load)));
      }
    }
    const p95 = (times: number[]) => times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1];
    const baseline = p95(directSamples);
    const cached = p95(groupedSamples);
    const change = 100 * (1 - cached / baseline);
    const summary = `### Studio benchmark reads\n\nP95 across 1,600 identical reads per mode at concurrency 16 was ${baseline.toFixed(2)} ms for direct PostgreSQL reads and ${cached.toFixed(2)} ms for coalesced version-checked reads (${Math.abs(change).toFixed(1)}% ${change >= 0 ? 'lower' : 'higher'}). This is a repeated-record fixture, excluding HTTP and network transit.\n`;
    if (processEnvironment.GITHUB_STEP_SUMMARY) {
      appendFileSync(processEnvironment.GITHUB_STEP_SUMMARY, summary);
    }
    console.log(summary);
    const patch = async (expectedVersion: number, status: string) =>
      app.request(url, { method: 'PATCH', headers, body: JSON.stringify({ expectedVersion, status }) });
    expect((await patch(1, 'WARMING')).status).toBe(200);
    expect(await redis.get(redisKey)).toBeNull();
    expect(await second.read(tenant, id, load)).toMatchObject({ version: 2, status: 'WARMING' });
    expect((await patch(2, 'PURGED')).status).toBe(200);
    expect(await redis.get(redisKey)).toBeNull();
    expect(await second.read(tenant, id, load)).toMatchObject({ version: 3, status: 'PURGED' });
    expect(await redis.get(redisKey)).toBeNull();
    expect((await patch(3, 'WARMING')).status).toBe(200);
    expect(await second.read(tenant, id, load)).toMatchObject({ version: 4 });
    await redis.del(redisKey);
    redis.disconnect();
    expect((await app.request(url, { headers })).status).toBe(200);
    expect(
      (await app.request(`${path}/${id}`, { method: 'DELETE', headers: { ...headers, 'if-match': '"4"' } })).status,
    ).toBe(200);
    expect(await second.read(tenant, id, load)).toBeNull();
  } finally {
    if (redisKey && redis.status === 'ready') {
      await redis.del(redisKey);
    }
    redis.disconnect();
    await prisma.documensoPerfBenchmarkRunsF21.deleteMany({ where: { tenant_id: tenant } });
    await prisma.documensoProdUsageLedger.deleteMany({ where: { tenant_id: tenant } });
    await prisma.$executeRaw`DELETE FROM documenso_prod_tenant_limits WHERE tenant_id=${tenant}`;
  }
}, 60000);
