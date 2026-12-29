import { prisma } from '@documenso/prisma';
import { type F17PayloadState, f17CreateSchema } from '../../core/prod-batch-4/f17_storage_partitions';
import { archiveStore } from '../../core/prod-batch-4/f17_store';
import { isFeatureEnabled } from '../../core/prod-foundation/feature-access';
import { progressHistory } from '../../core/prod-foundation/progress';
import { restoreLedger, snapshotLedger } from '../../db/storage/postgres_object_store_partitioning_backup_adapter';

async function run() {
  const [action, tenantId, id, file] = process.argv.slice(2);
  if (
    !file ||
    !id ||
    !tenantId ||
    !['publish', 'recover', 'publish-ledger', 'recover-ledger'].includes(action) ||
    !isFeatureEnabled(process.env, 'R33-F17', tenantId)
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
  const store = archiveStore(process.env);
  if (action === 'publish' || action === 'publish-ledger') {
    if (row.status !== 'BACKING_UP') {
      throw new Error('Start a backup first');
    }
    if (action === 'publish-ledger') {
      await snapshotLedger(target, file);
    }
    const { checksum, versionId, size } = await store.publish(target, file);
    console.log(JSON.stringify({ backupChecksumHex: checksum, versionId, size, expectedVersion: row.version }));
    return;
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
      process.env.DOCUMENSO_BACKUP_RESTORE_DATABASE_URL ?? '',
    );
    console.log(JSON.stringify({ restored }));
    return;
  }
  console.log('Verified archived bytes. Restore into an isolated database.');
}
run()
  .catch(() => {
    console.error(
      'Archive operation failed. Check tenant enablement, state, archive integrity and storage permissions.',
    );
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
