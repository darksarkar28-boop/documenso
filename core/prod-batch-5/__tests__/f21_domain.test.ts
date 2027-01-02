import { expect, it } from 'vitest';
import { BenchmarkCache, connectBenchmarkCache, primaryHeaders } from '../f21_cache';
import { evaluateEdgeLatencySla, f21CreateSchema, f21UpdateSchema, singleflight } from '../f21_edge_caching';

it('coalesces only simultaneous reads of the same scope and frees rejected requests', async () => {
  const read = singleflight<number>();
  let loads = 0;
  const load = () => Promise.resolve(++loads);
  expect(await Promise.all([read('a', load), read('a', load), read('b', load)])).toEqual([1, 1, 2]);
  await expect(read('a', () => Promise.reject(new Error('unavailable')))).rejects.toThrow('unavailable');
  expect(await read('a', load)).toBe(3);
});
it('rejects impossible cache counters and caller promotion to optimal', () => {
  expect(
    f21CreateSchema.safeParse({
      routePattern: '/read',
      cacheTier: 'EDGE_CDN',
      ttlSeconds: 10,
      baselineP95Ms: 100,
      observedP95Ms: 5,
      totalRequests: 3,
      cacheHits: 4,
    }).success,
  ).toBe(false);
  expect(f21UpdateSchema.safeParse({ expectedVersion: 1, status: 'OPTIMAL' }).success).toBe(false);
});

it('bounds distinct in-flight reads while admitting duplicates and preserving a replacement after invalidation', async () => {
  const read = singleflight<number>(1);
  const deferred = () => {
    let finish!: (value: number) => void;
    const promise = new Promise<number>((resolve) => {
      finish = resolve;
    });
    return { promise, finish };
  };
  const older = deferred();
  const newer = deferred();
  const initial = read('a', () => older.promise);
  expect(read('a', () => Promise.resolve(0))).toBe(initial);
  await expect(read('b', () => Promise.resolve(0))).rejects.toThrow('Concurrent read limit');
  read.invalidate('a');
  const current = read('a', () => newer.promise);
  older.finish(1);
  expect(await initial).toBe(1);
  expect(read('a', () => Promise.resolve(0))).toBe(current);
  newer.finish(2);
  expect(await current).toBe(2);
  expect(await read('b', () => Promise.resolve(3))).toBe(3);
});

it('does not promote a near miss when the displayed reduction rounds up to 40 percent', () => {
  const measure = (observedP95Ms: number) =>
    evaluateEdgeLatencySla({
      baselineP95Ms: 100,
      observedP95Ms,
      cacheHits: 1,
      coalescedRequests: 0,
      totalRequests: 1,
    });
  expect(measure(60.001)).toMatchObject({ latencyReductionPct: 40, slaMet: false });
  expect(measure(60).slaMet).toBe(true);
});

it('requires an enabled tenant and independent secrets before connecting the benchmark cache', () => {
  const key = 'c'.repeat(32);
  const config = {
    DOCUMENSO_PROD_FEATURES: 'R33-F21',
    DOCUMENSO_PROD_TENANTS_R33_F21: 'tenant-a',
    DOCUMENSO_BENCHMARK_REDIS_URL: 'redis://127.0.0.1:16379',
    DOCUMENSO_BENCHMARK_CACHE_KEY: key,
  };
  expect(connectBenchmarkCache({ ...config, DOCUMENSO_PROD_TENANTS_R33_F21: ' ' })).toBeUndefined();
  expect(connectBenchmarkCache({ ...config, DOCUMENSO_PROD_SIGNING_SECRET: key })).toBeUndefined();
  expect(connectBenchmarkCache({ ...config, NEXTAUTH_SECRET: key })).toBeUndefined();
  expect(() =>
    connectBenchmarkCache({
      ...config,
      DOCUMENSO_EDGE_PURGE_URL: 'https://purge.example.invalid',
      DOCUMENSO_EDGE_PURGE_TOKEN: key,
    }),
  ).toThrow('Invalid edge purge credentials');
  expect(connectBenchmarkCache(config)).toBeInstanceOf(BenchmarkCache);
});

it('rejects plaintext remote Redis and non-direct primary connection strings', () => {
  expect(() =>
    connectBenchmarkCache({
      DOCUMENSO_PROD_FEATURES: 'R33-F21',
      DOCUMENSO_PROD_TENANTS_R33_F21: 'tenant-a',
      DOCUMENSO_BENCHMARK_REDIS_URL: 'redis://redis.example.invalid',
      DOCUMENSO_BENCHMARK_CACHE_KEY: 'c'.repeat(32),
    }),
  ).toThrow('Benchmark Redis requires TLS outside loopback');
  expect(() => primaryHeaders('postgresql://db.example.invalid/app?sslmode=disable')).toThrow(
    'Expected a direct PostgreSQL URL',
  );
});
