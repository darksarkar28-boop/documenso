import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { z } from 'zod';

export const archiveConfig = z.object({
  DOCUMENSO_BACKUP_BUCKET: z.string().min(3).max(63),
  DOCUMENSO_BACKUP_OWNER: z.string().regex(/^\d{12}$/),
  DOCUMENSO_BACKUP_REGION: z.string().regex(/^[a-z0-9-]+$/),
  DOCUMENSO_BACKUP_KMS_KEY_ARN: z
    .string()
    .regex(/^arn:(aws|aws-cn|aws-us-gov):kms:[a-z0-9-]+:\d{12}:key\/[A-Za-z0-9-]+$/),
});

const protectedVersion = z.object({
  VersionId: z
    .string()
    .min(1)
    .max(1024)
    .refine((id) => id !== 'null'),
  ContentLength: z.number().int().positive(),
  ServerSideEncryption: z.enum(['aws:kms', 'aws:kms:dsse']),
  SSEKMSKeyId: z.string().min(1),
  ChecksumType: z.literal('FULL_OBJECT'),
  ChecksumSHA256: z.string(),
  LastModified: z.date(),
  ObjectLockMode: z.literal('COMPLIANCE'),
  ObjectLockRetainUntilDate: z.date(),
  DeleteMarker: z.literal(false).optional(),
});

export type ArchiveReceipt = {
  versionId: string;
  retainUntil: string;
  keyArn: string;
  size: number;
  objectKey: string;
};
type ExpectedArchive = { checksum: string; keyArn: string; days: number; objectKey: string };

export const validateArchiveMetadata = (
  raw: unknown,
  expected: ExpectedArchive,
  now = Date.now(),
): ArchiveReceipt | null => {
  const parsed = protectedVersion.safeParse(raw);
  if (!parsed.success) {
    return null;
  }
  const data = parsed.data;
  const expiry = data.ObjectLockRetainUntilDate.getTime();
  if (
    !Number.isSafeInteger(expected.days) ||
    expected.days < 7 ||
    expected.days > 3650 ||
    data.SSEKMSKeyId !== expected.keyArn ||
    !/^[0-9a-f]{64}$/.test(expected.checksum) ||
    Buffer.from(expected.checksum, 'hex').toString('base64') !== data.ChecksumSHA256 ||
    data.LastModified.getTime() > now ||
    expiry <= now ||
    expiry < data.LastModified.getTime() + expected.days * 86400000
  ) {
    return null;
  }
  return {
    versionId: data.VersionId,
    retainUntil: data.ObjectLockRetainUntilDate.toISOString(),
    keyArn: expected.keyArn,
    size: data.ContentLength,
    objectKey: expected.objectKey,
  };
};

export type VerifyArchive = (target: {
  bucket: string;
  objectKey: string;
  days: number;
  checksum: string;
}) => Promise<ArchiveReceipt | null>;

export const createArchiveVerifier = (
  env: Record<string, string | undefined>,
  transport?: S3Client,
): VerifyArchive | undefined => {
  const parsed = archiveConfig.safeParse(env);
  if (!parsed.success) {
    return undefined;
  }
  const settings = parsed.data;
  const client = transport ?? new S3Client({ region: settings.DOCUMENSO_BACKUP_REGION, maxAttempts: 2 });
  return async ({ bucket, objectKey, days, checksum }) => {
    if (bucket !== settings.DOCUMENSO_BACKUP_BUCKET) {
      return null;
    }
    const metadata = await client.send(
      new HeadObjectCommand({
        Bucket: settings.DOCUMENSO_BACKUP_BUCKET,
        ExpectedBucketOwner: settings.DOCUMENSO_BACKUP_OWNER,
        Key: objectKey,
        ChecksumMode: 'ENABLED',
      }),
      { abortSignal: AbortSignal.timeout(4000) },
    );
    return validateArchiveMetadata(metadata, {
      days,
      objectKey,
      checksum,
      keyArn: settings.DOCUMENSO_BACKUP_KMS_KEY_ARN,
    });
  };
};
