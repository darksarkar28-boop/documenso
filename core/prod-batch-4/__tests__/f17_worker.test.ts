import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { S3Client } from '@aws-sdk/client-s3';
import { prisma } from '@documenso/prisma';
import { PrismaClient } from '@prisma/client';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { createLiveDocumensoAuthGuard } from '../../../apps/remix/server/api/prod-auth-guard';
import { createIsolatedF17App } from '../../../apps/remix/server/api/prod-batch-4/f17-mount';
import { tenantFeatureGuard } from '../../prod-foundation/feature-access';
import { signProdBearerToken } from '../../prod-foundation/prod_auth_guard';
import { postgresTenantPolicy, protectProductionMutations } from '../../prod-foundation/tenant-policy';
import { createArchiveVerifier } from '../f17_archive';
import { runArchiveOperation } from '../f17_worker';
import type { Batch4PrismaClientLike } from '../prisma_repositories';

it('publishes a tenant snapshot, verifies the catalog version and restores only the authenticated object', async () => {
  const url = new URL(process.env.NEXT_PRIVATE_DATABASE_URL ?? '');
  if (!['localhost', '127.0.0.1'].includes(url.hostname)) {
    throw new Error('Disposable PostgreSQL only');
  }
  url.pathname = '/documenso_recovery_f17_worker';
  const tenantId = randomUUID();
  const secret = randomBytes(48).toString('hex');
  const region = 'us-east-1';
  const bucket = 'studio-worker';
  const owner = '123456789012';
  const key = 'arn:aws:kms:' + region + ':' + owner + ':key/' + randomUUID();
  const env = {
    DOCUMENSO_PROD_SIGNING_SECRET: secret,
    DOCUMENSO_PROD_FEATURES: 'R33-F17',
    DOCUMENSO_PROD_TENANTS_R33_F17: tenantId,
    DOCUMENSO_BACKUP_BUCKET: bucket,
    DOCUMENSO_BACKUP_REGION: region,
    DOCUMENSO_BACKUP_OWNER: owner,
    DOCUMENSO_BACKUP_KMS_KEY_ARN: key,
    DOCUMENSO_BACKUP_RESTORE_DATABASE_URL: url.href,
  };
  const dir = await mkdtemp(join(tmpdir(), 'f17-worker-'));
  const source = join(dir, 'month.dump');
  const destination = join(dir, 'verified.dump');
  let bytes: Buffer | undefined;
  let path = '';
  let checksum = '';
  let mode = 'ok';
  const host = createServer(async (req, res) => {
    const endpoint = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (
      !req.headers.authorization?.startsWith('AWS4-HMAC-SHA256 ') ||
      req.headers['x-amz-expected-bucket-owner'] !== owner ||
      !endpoint.pathname.startsWith('/' + bucket + '/tenants/' + tenantId + '/buckets/2026-12/shard-')
    ) {
      res.writeHead(403).end();
      return;
    }
    if (req.method === 'PUT') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.from(chunk));
      }
      bytes = Buffer.concat(chunks);
      checksum = createHash('sha256').update(bytes).digest('base64');
      if (
        req.headers['x-amz-checksum-sha256'] !== checksum ||
        req.headers['x-amz-server-side-encryption-aws-kms-key-id'] !== key ||
        req.headers['x-amz-object-lock-mode'] !== 'COMPLIANCE' ||
        req.headers['x-amz-server-side-encryption'] !== 'aws:kms'
      ) {
        res.writeHead(400).end();
        return;
      }
      path = endpoint.pathname;
      res.writeHead(200, { 'x-amz-version-id': 'pinned' }).end();
      return;
    }
    if (
      !bytes ||
      endpoint.pathname !== path ||
      req.headers['x-amz-checksum-mode'] !== 'ENABLED' ||
      (req.method === 'GET' && endpoint.searchParams.get('versionId') !== 'pinned')
    ) {
      res.writeHead(404).end();
      return;
    }
    const reply = Buffer.from(bytes);
    if (mode === 'corrupt') {
      reply[0] ^= 1;
    }
    res
      .writeHead(200, {
        'x-amz-version-id': mode === 'replaced' ? 'other' : 'pinned',
        'x-amz-server-side-encryption': 'aws:kms',
        'x-amz-server-side-encryption-aws-kms-key-id': key,
        'x-amz-checksum-type': 'FULL_OBJECT',
        'x-amz-checksum-sha256': checksum,
        'x-amz-object-lock-mode': mode === 'unlocked' ? 'GOVERNANCE' : 'COMPLIANCE',
        'x-amz-object-lock-retain-until-date': new Date(Date.now() + 31 * 86400000).toISOString(),
        'last-modified': new Date().toUTCString(),
        'content-length': reply.length,
      })
      .end(req.method === 'GET' ? reply : undefined);
  });
  host.listen(0, '127.0.0.1');
  await once(host, 'listening');
  const address = host.address();
  if (!address || typeof address === 'string') {
    throw new Error('Missing listener');
  }
  const client = new S3Client({
    region,
    endpoint: 'http://127.0.0.1:' + address.port,
    forcePathStyle: true,
    maxAttempts: 1,
    credentials: { accessKeyId: 'local', secretAccessKey: randomBytes(32).toString('hex') },
  });
  const reader = new PrismaClient({ datasourceUrl: url.href });
  let created = false;
  const where = { tenant_id: tenantId };
  try {
    const guard = createLiveDocumensoAuthGuard(env);
    const app = new Hono();
    app.use('/api/v2/documenso/*', protectProductionMutations(guard, postgresTenantPolicy(prisma)));
    app.route(
      '/api/v2',
      createIsolatedF17App({
        authGuard: tenantFeatureGuard(guard, 'R33-F17', env),
        prismaClient: prisma as unknown as Batch4PrismaClientLike,
        verifyArchive: createArchiveVerifier(env, client),
        getSigningSecret: () => secret,
      }),
    );
    const token = signProdBearerToken(
      { tenantId, actorId: '37', roles: ['admin'], email: 'ops@example.org', exp: Math.floor(Date.now() / 1000) + 300 },
      secret,
    );
    const headers = { 'x-tenant-id': tenantId, authorization: 'Bearer ' + token, 'content-type': 'application/json' };
    const root = '/api/v2/documenso/storage-partitions';
    const response = await app.request(root, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': randomUUID() },
      body: JSON.stringify({
        tableName: 'documenso_prod_usage_ledger',
        timeBucketIsoMonth: '2026-12',
        objectStoreBucket: bucket,
        backupRetentionDays: 30,
      }),
    });
    expect(response.status).toBe(201);
    const { record } = await response.json();
    const patch = (status: string, expectedVersion: number, backupChecksumHex?: string) =>
      app.request(root + '/' + record.id, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ status, expectedVersion, backupChecksumHex }),
      });
    const publish = () => runArchiveOperation(['publish-ledger', tenantId, record.id, source], env, client);
    const recover = () => runArchiveOperation(['recover-ledger', tenantId, record.id, destination], env, client);
    await expect(publish()).rejects.toThrow('Start a backup');
    expect((await patch('BACKING_UP', 1)).status).toBe(200);
    const entryId = randomUUID();
    await prisma.documensoProdUsageLedger.create({
      data: {
        id: entryId,
        tenant_id: tenantId,
        actor_id: '37',
        feature_code: 'R33-F17',
        resource_id: record.id,
        units_consumed: 7,
        idempotency_key: randomUUID(),
        created_at: new Date('2026-12-06T00:00:00Z'),
      },
    });
    const result = await publish();
    if (typeof result === 'string' || !('backupChecksumHex' in result)) {
      throw new Error('Missing publication receipt');
    }
    expect(result).toMatchObject({ versionId: 'pinned', expectedVersion: 2 });
    await expect(recover()).rejects.toThrow('Missing receipt');
    mode = 'unlocked';
    expect((await patch('ARCHIVED', 2, result.backupChecksumHex)).status).toBe(409);
    mode = 'ok';
    expect((await patch('ARCHIVED', 2, result.backupChecksumHex)).status).toBe(200);
    for (mode of ['replaced', 'corrupt']) {
      await expect(recover()).rejects.toThrow();
      await expect(readFile(destination)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    await prisma.$executeRaw`CREATE DATABASE documenso_recovery_f17_worker TEMPLATE template0`;
    created = true;
    mode = 'ok';
    const restored = await recover();
    expect(restored).toMatchObject({ restored: expect.any(Number) });
    expect(await readFile(destination)).toEqual(await readFile(source));
    expect(
      await reader.$queryRaw`SELECT tenant_id,units_consumed FROM f17_restored.ledger WHERE id=${entryId}`,
    ).toEqual([{ tenant_id: tenantId, units_consumed: 7 }]);
    await expect(recover()).rejects.toMatchObject({ code: 'EEXIST' });
  } finally {
    client.destroy();
    host.closeAllConnections();
    host.close();
    await reader.$disconnect();
    if (created) {
      await prisma.$executeRaw`DROP DATABASE documenso_recovery_f17_worker`;
    }
    await prisma.documensoStoragePartitionCatalogF17.deleteMany({ where });
    await prisma.documensoProdUsageLedger.deleteMany({ where });
    await prisma.$executeRaw`DELETE FROM documenso_prod_tenant_limits WHERE tenant_id=${tenantId}`;
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
