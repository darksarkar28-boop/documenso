import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { link, stat, unlink } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { z } from 'zod';
import { type ArchiveReceipt, archiveConfig, createArchiveVerifier, validateArchiveMetadata } from './f17_archive';
import { computeTenantShardPartition, f17CreateSchema } from './f17_storage_partitions';

export type CatalogTarget = { tenantId: string; id: string; partition: z.input<typeof f17CreateSchema> };
export interface ArchiveStore {
  publish(target: CatalogTarget, sourceFile: string): Promise<ArchiveReceipt & { checksum: string }>;
  recover(target: CatalogTarget, receipt: ArchiveReceipt, checksum: string, destination: string): Promise<void>;
}

// Only a trusted backup worker supplies filesystem paths. No HTTP endpoint
// accepts a source, output path, bucket override or custom S3 endpoint.
export function archiveStore(env: Record<string, string | undefined>, transport?: S3Client): ArchiveStore {
  const settings = archiveConfig.parse(env);
  const client = transport ?? new S3Client({ region: settings.DOCUMENSO_BACKUP_REGION, maxAttempts: 2 });
  const verify = createArchiveVerifier(env, client);
  if (!verify) {
    throw new Error('Archive verification unavailable');
  }
  const keyArn = settings.DOCUMENSO_BACKUP_KMS_KEY_ARN;
  const bucket = settings.DOCUMENSO_BACKUP_BUCKET;
  const owner = settings.DOCUMENSO_BACKUP_OWNER;
  function resolve({ tenantId, id, partition }: CatalogTarget, checksum: string) {
    const config = f17CreateSchema.parse(partition);
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id) || !/^[a-f0-9]{64}$/.test(checksum) || config.objectStoreBucket !== bucket) {
      throw new Error('Invalid backup target');
    }
    const { objectStorePrefix } = computeTenantShardPartition(tenantId, config.shardCount, config.timeBucketIsoMonth);
    const objectKey = `${objectStorePrefix}${config.tableName}/${id}/${checksum}.dump`;
    return { bucket, objectKey, keyArn, checksum, days: config.backupRetentionDays };
  }
  return {
    async publish(target, sourceFile) {
      const file = await stat(sourceFile);
      if (!file.isFile() || !file.size || file.size > 5 * 1024 ** 3) {
        throw new Error('Expected a nonempty single-part archive');
      }
      const digest = createHash('sha256');
      for await (const chunk of createReadStream(sourceFile)) {
        digest.update(chunk);
      }
      const checksum = digest.digest('hex');
      const expected = resolve(target, checksum);
      const body = createReadStream(sourceFile);
      try {
        const put = await client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: expected.objectKey,
            ExpectedBucketOwner: owner,
            Body: body,
            ContentLength: file.size,
            ServerSideEncryption: 'aws:kms',
            SSEKMSKeyId: keyArn,
            ChecksumSHA256: Buffer.from(checksum, 'hex').toString('base64'),
            ObjectLockMode: 'COMPLIANCE',
            ObjectLockRetainUntilDate: new Date(Date.now() + expected.days * 86400000 + 300000),
          }),
          { abortSignal: AbortSignal.timeout(900000) },
        );
        const receipt = await verify(expected);
        if (!receipt || receipt.versionId !== put.VersionId || receipt.size !== file.size) {
          throw new Error('Could not confirm archive version');
        }
        return { ...receipt, checksum };
      } finally {
        body.destroy();
      }
    },
    async recover(target, receipt, checksum, destination) {
      const expected = resolve(target, checksum);
      if (
        receipt.objectKey !== expected.objectKey ||
        receipt.keyArn !== keyArn ||
        !receipt.versionId ||
        receipt.versionId === 'null' ||
        !Number.isFinite(Date.parse(receipt.retainUntil)) ||
        !Number.isSafeInteger(receipt.size) ||
        receipt.size <= 0 ||
        receipt.size > 5 * 1024 ** 3
      ) {
        throw new Error('Invalid archive receipt');
      }
      const response = await client.send(
        new GetObjectCommand({
          Bucket: bucket,
          Key: expected.objectKey,
          ExpectedBucketOwner: owner,
          VersionId: receipt.versionId,
          ChecksumMode: 'ENABLED',
        }),
        { abortSignal: AbortSignal.timeout(900000) },
      );
      const stream = response.Body;
      if (!(stream instanceof Readable)) {
        throw new Error('Missing archive stream');
      }
      const temporary = `${destination}.${randomUUID()}.part`;
      const digest = createHash('sha256');
      let bytes = 0;
      try {
        const checked = validateArchiveMetadata(response, expected);
        if (
          !checked ||
          checked.versionId !== receipt.versionId ||
          checked.size !== receipt.size ||
          Date.parse(checked.retainUntil) < Date.parse(receipt.retainUntil)
        ) {
          throw new Error('Mismatched archive metadata');
        }
        await pipeline(
          stream,
          new Transform({
            transform(chunk, _encoding, done) {
              bytes += chunk.length;
              if (bytes > receipt.size) {
                done(new Error('Oversized archive'));
                return;
              }
              digest.update(chunk);
              done(null, chunk);
            },
          }),
          createWriteStream(temporary, { flags: 'wx', mode: 0o600 }),
        );
        if (bytes !== receipt.size || digest.digest('hex') !== checksum) {
          throw new Error('Invalid archive bytes');
        }
        // Publish only verified bytes. Do not replace a pre-existing restore.
        await link(temporary, destination);
      } finally {
        stream.destroy();
        await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') {
            throw error;
          }
        });
      }
    },
  };
}
