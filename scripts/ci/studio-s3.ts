import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { S3Client } from '@aws-sdk/client-s3';
import { archiveStore } from '../../core/prod-batch-4/f17_store';

export async function exerciseArchive(input: Buffer) {
  const dir = await mkdtemp(join(tmpdir(), 'studio-archive-'));
  const bucket = 'studio-drill';
  const owner = '123456789012';
  const region = 'us-east-1';
  const arn = `arn:aws:kms:${region}:${owner}:key/11111111-1111-4111-a111-111111111111`;
  const settings = {
    DOCUMENSO_BACKUP_BUCKET: bucket,
    DOCUMENSO_BACKUP_OWNER: owner,
    DOCUMENSO_BACKUP_REGION: region,
    DOCUMENSO_BACKUP_KMS_KEY_ARN: arn,
  };
  const target = {
    tenantId: 'drill_0',
    id: 'snapshot_1',
    partition: {
      objectStoreBucket: bucket,
      tableName: 'event_store',
      timeBucketIsoMonth: '2026-12',
      backupRetentionDays: 30,
    },
  };
  const checksum = createHash('sha256').update(input).digest('base64');
  let object: Buffer | undefined;
  let location = '';
  let mode = 'ok';
  let authorized = 0;
  let versionReads = 0;
  const host = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (
      req.headers['x-amz-expected-bucket-owner'] !== owner ||
      !req.headers.authorization?.startsWith('AWS4-HMAC-SHA256 ') ||
      !url.pathname.startsWith(`/${bucket}/tenants/drill_0/buckets/2026-12/shard-`)
    ) {
      res.writeHead(403).end();
      return;
    }
    authorized++;
    if (req.method === 'PUT') {
      const parts: Buffer[] = [];
      for await (const part of req) {
        parts.push(part);
      }
      object = Buffer.concat(parts);
      if (
        !object.equals(input) ||
        req.headers['x-amz-server-side-encryption'] !== 'aws:kms' ||
        req.headers['x-amz-server-side-encryption-aws-kms-key-id'] !== arn ||
        req.headers['x-amz-checksum-sha256'] !== checksum ||
        req.headers['x-amz-object-lock-mode'] !== 'COMPLIANCE' ||
        !(Date.parse(String(req.headers['x-amz-object-lock-retain-until-date'])) >= Date.now() + 30 * 86400000)
      ) {
        res.writeHead(400).end();
        return;
      }
      location = url.pathname;
      res.writeHead(200, { 'x-amz-version-id': 'v1' }).end();
      return;
    }
    if (!object || url.pathname !== location || req.headers['x-amz-checksum-mode'] !== 'ENABLED' || mode === 'denied') {
      res.writeHead(403).end();
      return;
    }
    if (req.method === 'GET') {
      if (url.searchParams.get('versionId') !== 'v1') {
        res.writeHead(404).end();
        return;
      }
      versionReads++;
    }
    const headers = {
      'x-amz-version-id': mode === 'replaced' ? 'v2' : 'v1',
      'x-amz-object-lock-mode': mode === 'unlocked' ? 'GOVERNANCE' : 'COMPLIANCE',
      'x-amz-object-lock-retain-until-date': new Date(Date.now() + 31 * 86400000).toISOString(),
      'x-amz-server-side-encryption': 'aws:kms',
      'x-amz-server-side-encryption-aws-kms-key-id': mode === 'wrong-key' ? `${arn}0` : arn,
      'x-amz-checksum-type': 'FULL_OBJECT',
      'x-amz-checksum-sha256': checksum,
      'last-modified': new Date().toUTCString(),
      'content-length': object.length,
    };
    const bytes = Buffer.from(object);
    if (mode === 'corrupted') {
      bytes[0] ^= 1;
    }
    res.writeHead(200, headers).end(req.method === 'GET' ? bytes : undefined);
  });
  host.listen(0, '127.0.0.1');
  await once(host, 'listening');
  const addr = host.address();
  assert(addr && typeof addr !== 'string');
  const client = new S3Client({
    region,
    forcePathStyle: true,
    endpoint: `http://127.0.0.1:${addr.port}`,
    maxAttempts: 1,
    credentials: { accessKeyId: 'local', secretAccessKey: randomBytes(32).toString('hex') },
  });
  try {
    const storage = archiveStore(settings, client);
    const source = join(dir, 'source');
    const destination = join(dir, 'restore');
    await writeFile(source, input);
    const receipt = await storage.publish(target, source);
    assert.equal(authorized, 2);
    assert.equal(receipt.versionId, 'v1');
    await assert.rejects(storage.recover({ ...target, tenantId: 'foreign' }, receipt, receipt.checksum, destination));
    assert.equal(authorized, 2);
    for (mode of ['wrong-key', 'denied', 'replaced', 'unlocked', 'corrupted']) {
      await assert.rejects(storage.recover(target, receipt, receipt.checksum, destination));
      await assert.rejects(readFile(destination), { code: 'ENOENT' });
    }
    mode = 'ok';
    await storage.recover(target, receipt, receipt.checksum, destination);
    await assert.rejects(storage.recover(target, receipt, receipt.checksum, destination), { code: 'EEXIST' });
    assert.equal(versionReads, 6);
    const restored = await readFile(destination);
    assert.deepEqual(restored, input);
    return restored;
  } finally {
    client.destroy();
    host.close();
    host.closeAllConnections();
    await rm(dir, { recursive: true, force: true });
  }
}
