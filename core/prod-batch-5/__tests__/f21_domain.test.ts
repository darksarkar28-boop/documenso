import { expect, it } from 'vitest';
import { f21CreateSchema, f21UpdateSchema, singleflight } from '../f21_edge_caching';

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
