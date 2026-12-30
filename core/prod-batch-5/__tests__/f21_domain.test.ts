import { expect, it } from 'vitest';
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
