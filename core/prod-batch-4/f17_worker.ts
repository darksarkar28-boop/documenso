import type { S3Client } from '@aws-sdk/client-s3';
import { prisma } from '@documenso/prisma';
import { restoreLedger, snapshotLedger } from '../../db/storage/postgres_object_store_partitioning_backup_adapter';
import { isFeatureEnabled } from '../prod-foundation/feature-access';
import { progressHistory } from '../prod-foundation/progress';
import { type F17PayloadState, f17CreateSchema } from './f17_storage_partitions';
import { archiveStore } from './f17_store';

export const runArchiveOperation = async (
  [action, tenantId, id, file]: readonly string[],
  env: Record<string, string | undefined>,
  client?: S3Client,
) => {
  if (
    !file ||
    !id ||
    !tenantId ||
    !['publish', 'recover', 'publish-ledger', 'recover-ledger'].includes(action) ||
    !isFeatureEnabled(env, 'R33-F17', tenantId)
  ) {
    throw new Error('Invalid or disabled storage request');
  }
  const row = await prisma.documensoStoragePartitionCatalogF17.findFirst({
    where: { tenant_id: tenantId, id, deleted_at: null },
  });
  if (!row || !progressHistory(row)) {
    throw new Error('Missing or invalid catalog record');
  }
  const partition = f17CreateSchema.parse(row.payload_json);
  const payload = row.payload_json as unknown as F17PayloadState;
  const target = { tenantId, id, partition };
  const store = archiveStore(env, client);
  if (action === 'publish' || action === 'publish-ledger') {
    if (row.status !== 'BACKING_UP') {
      throw new Error('Start a backup first');
    }
    if (action === 'publish-ledger') {
      await snapshotLedger(target, file);
    }
    const { checksum, versionId, size } = await store.publish(target, file);
    return { backupChecksumHex: checksum, versionId, size, expectedVersion: row.version };
  }
  if (row.status !== 'ARCHIVED' || !payload.backupChecksumHex || !payload.archiveReceipt) {
    throw new Error('Missing receipt');
  }
  await store.recover(target, payload.archiveReceipt, payload.backupChecksumHex, file);
  if (action === 'recover-ledger') {
    const restored = await restoreLedger(
      target,
      file,
      payload.backupChecksumHex,
      env.DOCUMENSO_BACKUP_RESTORE_DATABASE_URL ?? '',
    );
    return { restored };
  }
  return 'Verified archived bytes. Restore into an isolated database.';
};
