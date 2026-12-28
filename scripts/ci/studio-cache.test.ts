import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { env as processEnvironment } from 'node:process';
import { prisma } from '@documenso/prisma';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import Redis from 'ioredis';
import { expect, it } from 'vitest';
import { createLiveDocumensoAuthGuard } from '../../apps/remix/server/api/prod-auth-guard';
import { createIsolatedF21App } from '../../apps/remix/server/api/prod-batch-5/f21-mount';
import type { FeatureStateRow } from '../../core/prod-batch-1/prisma_repositories';
import {
  type AuditTransition,
  appendAuditTransition,
  computePayloadHash,
} from '../../core/prod-batch-1/shared_primitives';
import { BenchmarkCache, benchmarkKey, primaryHeaders } from '../../core/prod-batch-5/f21_cache';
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
  const poolA = primaryHeaders(database.toString());
  const poolB = primaryHeaders(database.toString());
  const first = new BenchmarkCache(redis, encryptionKey, undefined, poolA);
  const second = new BenchmarkCache(redis, encryptionKey, undefined, poolB);
  const listeners: ReturnType<typeof serve>[] = [];
  const keys = new Set<string>();
  const mounted = (cache?: BenchmarkCache) => {
    const app = new Hono();
    const guard = createLiveDocumensoAuthGuard(env);
    app.use('*', protectProductionMutations(guard, postgresTenantPolicy(prisma)));
    app.route(
      '/',
      createIsolatedF21App({
        authGuard: tenantFeatureGuard(guard, 'R33-F21', env),
        prismaClient: prisma as unknown as Batch5PrismaClientLike,
        cache,
        getSigningSecret: () => secret,
      }),
    );
    return app;
  };
  const app = mounted(first);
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
    const current = await poolA.read(tenant, [id]);
    expect(current).toHaveLength(1);
    expect(current[0]).toMatchObject({ id, version: 1, tenant_id: tenant });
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

    // Overlap two full batches and a partial one with a foreign tenant using
    // exactly the same record ID. Missing rows must never trigger a payload read.
    const requests = Array.from({ length: 130 }, (_, index) =>
      second.read(tenant, index % 2 ? id : randomUUID(), load),
    );
    const [rows, foreign] = await Promise.all([Promise.all(requests), second.read(other, id, load)]);
    expect(foreign).toBeNull();
    expect(rows.map((row) => row?.id ?? null)).toEqual(requests.map((_, index) => (index % 2 ? id : null)));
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
    // Two independent Hono apps share only PostgreSQL and Redis. Run an
    // equivalent pair without Redis to isolate HTTP and auth overhead.
    const extraIds: string[] = [id];
    for (let i = 1; i < 4; i++) {
      const extra = await app.request(path, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': randomUUID() },
        body: JSON.stringify({
          routePattern: `/reports/private-${i}`,
          cacheTier: 'HYBRID_SINGLEFLIGHT',
          ttlSeconds: 60,
          baselineP95Ms: 100,
          observedP95Ms: 95,
        }),
      });
      expect(extra.status).toBe(201);
      const nextId = String((await extra.json()).record.id);
      extraIds.push(nextId);
      keys.add(benchmarkKey(tenant, nextId));
    }
    const startHost = async (cache?: BenchmarkCache) => {
      const service = mounted(cache);
      const server = serve({ hostname: '127.0.0.1', port: 0, fetch: service.fetch });
      if ('keepAliveTimeout' in server) {
        server.keepAliveTimeout = 60000;
      }
      listeners.push(server);
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Expected a loopback port');
      }
      return `http://127.0.0.1:${address.port}`;
    };
    const plain = [await startHost(), await startHost()];
    const hosts = [await startHost(first), await startHost(second)];
    const get = async (origin: string, recordId: string, version: number, route: string) => {
      const start = performance.now();
      const response = await fetch(`${origin}${route}/${recordId}`, { headers });
      const result = await response.json();
      const ms = performance.now() - start;
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toContain('no-store');
      expect(result).toMatchObject({ auditValid: true, record: { id: recordId, tenant_id: tenant, version } });
      return ms;
    };
    const benchmark = async (records: string[], version: number) => {
      const batch = (origins: string[], offset: number) =>
        Promise.all(
          Array.from({ length: 8 }, (_, i) =>
            get(origins[i % 2], records[(Math.floor(i / 2) + offset) % 4], version, offset % 2 ? path : alias),
          ),
        );
      const directHttp: number[] = [],
        cachedHttp: number[] = [];
      for (let i = 0; i < 32; i++) {
        if (i % 2 === 0) {
          directHttp.push(...(await batch(plain, i)));
        }
        cachedHttp.push(...(await batch(hosts, i)));
        if (i % 2 !== 0) {
          directHttp.push(...(await batch(plain, i)));
        }
      }
      const httpBaseline = p95(directHttp);
      const httpCached = p95(cachedHttp);
      const reduction = 100 * (1 - httpCached / httpBaseline);
      const report = `Loopback HTTP P95 (audit depth ${version}) across two app instances and four records (256 requests per mode at concurrency 8, including first reads) was ${httpBaseline.toFixed(2)} ms with coalescing alone and ${httpCached.toFixed(2)} ms with the versioned cache. Reduction was ${reduction.toFixed(1)}%. The 40% target was ${reduction >= 40 ? 'met' : 'missed'} on this fixture. Deployment latency needs separate measurement.\n`;
      console.log(report);
      if (processEnvironment.GITHUB_STEP_SUMMARY) {
        appendFileSync(processEnvironment.GITHUB_STEP_SUMMARY, report);
      }

      return reduction;
    };
    await benchmark(extraIds, 1);
    // Keep the original small fixture. Both arms also serve identical
    // records with a realistic history, including initial cache misses.
    const historyIds: string[] = [];
    const seeds = await prisma.documensoPerfBenchmarkRunsF21.findMany({
      where: { tenant_id: tenant, id: { in: extraIds } },
    });
    for (const seed of seeds) {
      const copy = randomUUID();
      const payload = seed.payload_json as { auditChain: AuditTransition[] };
      let history = payload.auditChain;
      for (let step = 1; step < 64; step++) {
        history = appendAuditTransition(history, {
          fromStatus: history[step - 1].toStatus,
          toStatus: step % 2 ? 'WARMING' : 'SLA_MISSED',
          actorId: '46',
          payloadHash: computePayloadHash({ version: step + 1, copy }),
        });
      }
      const last = history[history.length - 1];
      await prisma.documensoPerfBenchmarkRunsF21.create({
        data: {
          ...seed,
          id: copy,
          idempotency_key: copy,
          status: last.toStatus,
          version: history.length,
          audit_checksum: last.auditChecksum,
          payload_json: JSON.parse(JSON.stringify({ ...payload, auditChain: history })),
        },
      });
      keys.add(benchmarkKey(tenant, copy));
      historyIds.push(copy);
    }
    expect(historyIds).toHaveLength(4);
    const historyReduction = await benchmark(historyIds, 64);
    expect(historyReduction).toBeGreaterThanOrEqual(40);
    const patch = async (expectedVersion: number, status: string) =>
      app.request(url, { method: 'PATCH', headers, body: JSON.stringify({ expectedVersion, status }) });
    expect((await patch(1, 'WARMING')).status).toBe(200);
    expect(await redis.get(redisKey)).toBeNull();
    expect(await second.read(tenant, id, load)).toMatchObject({ version: 2, status: 'WARMING' });
    await get(hosts[1], id, 2, path);
    expect((await patch(2, 'PURGED')).status).toBe(200);
    expect(await redis.get(redisKey)).toBeNull();
    expect(await second.read(tenant, id, load)).toMatchObject({ version: 3, status: 'PURGED' });
    expect(await redis.get(redisKey)).toBeNull();
    await get(hosts[0], id, 3, alias);
    expect((await patch(3, 'WARMING')).status).toBe(200);
    expect(await second.read(tenant, id, load)).toMatchObject({ version: 4 });
    await redis.del(redisKey, ...keys);
    redis.disconnect();
    expect((await app.request(url, { headers })).status).toBe(200);
    expect(
      (await app.request(`${path}/${id}`, { method: 'DELETE', headers: { ...headers, 'if-match': '"4"' } })).status,
    ).toBe(200);
    expect(await second.read(tenant, id, load)).toBeNull();
  } finally {
    await Promise.all([poolA.close(), poolB.close()]);
    for (const listener of listeners) {
      listener.close();
    }
    if (redisKey && redis.status === 'ready') {
      await redis.del(redisKey, ...keys);
    }
    redis.disconnect();
    await prisma.documensoPerfBenchmarkRunsF21.deleteMany({ where: { tenant_id: tenant } });
    await prisma.documensoProdUsageLedger.deleteMany({ where: { tenant_id: tenant } });
    await prisma.$executeRaw`DELETE FROM documenso_prod_tenant_limits WHERE tenant_id=${tenant}`;
  }
}, 60000);
