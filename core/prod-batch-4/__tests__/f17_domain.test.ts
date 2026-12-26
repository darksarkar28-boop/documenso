import { expect, it } from 'vitest';
import { computeTenantShardPartition, f17CreateSchema } from '../f17_storage_partitions';

it('keeps tenant storage keys segregated and rejects malformed bucket, month, table and shard parameters', () => {
  const place = computeTenantShardPartition('org1', 16, '2027-01');
  expect(place.objectStorePrefix).toMatch(/^tenants\/org1\/buckets\/2027-01\/shard-\d{3}\/$/);
  expect(() => computeTenantShardPartition('org1/../org2', 16, '2027-01')).toThrow(RangeError);
  expect(() => computeTenantShardPartition('org1', 0, '2027-01')).toThrow(RangeError);
  const base = { tableName: 'documents', objectStoreBucket: 'archive-org1', timeBucketIsoMonth: '2027-01' };
  expect(f17CreateSchema.safeParse(base).success).toBe(true);
  for (const invalid of [{ tableName: 'x.y' }, { objectStoreBucket: '../../bad' }, { timeBucketIsoMonth: '2027-13' }]) {
    expect(f17CreateSchema.safeParse({ ...base, ...invalid }).success).toBe(false);
  }
});
