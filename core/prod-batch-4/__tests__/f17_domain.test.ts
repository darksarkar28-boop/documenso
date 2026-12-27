import { expect, it } from 'vitest';
import { validateArchiveMetadata } from '../f17_archive';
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

it('requires a retained, versioned, encrypted full-object digest under the configured key', () => {
  const checksum = 'ab'.repeat(32);
  const now = Date.UTC(2026, 9, 20);
  const expected = { checksum, days: 30, keyArn: 'expected-key', objectKey: 'tenant/partition/backup.dump' };
  const data = {
    VersionId: 'version-3',
    ContentLength: 1024,
    ServerSideEncryption: 'aws:kms',
    SSEKMSKeyId: 'expected-key',
    ChecksumType: 'FULL_OBJECT',
    ChecksumSHA256: Buffer.from(checksum, 'hex').toString('base64'),
    LastModified: new Date(now),
    ObjectLockMode: 'COMPLIANCE',
    ObjectLockRetainUntilDate: new Date(now + 31 * 86400000),
  };
  expect(validateArchiveMetadata(data, expected, now)).toMatchObject({ versionId: 'version-3', size: 1024 });
  for (const change of [
    { VersionId: 'null' },
    { ObjectLockMode: 'GOVERNANCE' },
    { SSEKMSKeyId: 'different' },
    { ServerSideEncryption: 'AES256' },
    { ChecksumSHA256: 'invalid' },
    { ChecksumType: 'COMPOSITE' },
    { ContentLength: 0 },
    { ObjectLockRetainUntilDate: new Date(now + 3600000) },
    { DeleteMarker: true },
  ]) {
    expect(validateArchiveMetadata({ ...data, ...change }, expected, now)).toBeNull();
  }
  expect(validateArchiveMetadata(data, expected, now + 32 * 86400000)).toBeNull();
});
