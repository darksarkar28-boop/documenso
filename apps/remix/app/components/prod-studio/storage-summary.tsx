import { isRecordObject, type StudioRecord } from './studio-state';

const display = (value: unknown) => (typeof value === 'string' || typeof value === 'number' ? String(value) : '—');

export const StorageSummary = ({ records }: { records: readonly StudioRecord[] }) => (
  <section aria-label="Storage catalog" className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
    <h3 className="font-semibold">Storage catalog</h3>
    <p className="text-muted-foreground text-sm">
      A catalog entry describes the intended partition. The archive receipt records which object version passed storage
      checks. Restore results appear in the CI job summary.
    </p>
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead>
          <tr className="border-border border-b text-muted-foreground">
            {['Table and partition', 'Backup location', 'Target recovery point', 'Archive check', 'Retention'].map(
              (label) => (
                <th key={label} scope="col" className="px-3 py-2">
                  {label}
                </th>
              ),
            )}
          </tr>
        </thead>
        <tbody>
          {records.map(({ id, payload, status }) => {
            const receipt =
              status === 'ARCHIVED' && isRecordObject(payload?.archiveReceipt) ? payload.archiveReceipt : null;
            return (
              <tr key={id} className="border-border border-b last:border-b-0">
                <th scope="row" className="px-3 py-3 text-left font-medium">
                  {display(payload?.tableName)}
                  <code className="block font-normal text-muted-foreground text-xs">
                    {display(payload?.partitionName)}
                  </code>
                </th>
                <td className="max-w-xs break-all px-3 py-3 font-mono text-xs">
                  {display(payload?.objectStoreBucket)}/{display(payload?.objectStorePrefix)}
                </td>
                <td className="px-3 py-3 tabular-nums">{display(payload?.rpoMinutes)} min</td>
                <td className="max-w-xs break-all px-3 py-3">
                  {receipt ? (
                    <>
                      Verified version <code>{display(receipt.versionId)}</code>
                      <span className="block text-xs">{display(receipt.size)} bytes</span>
                    </>
                  ) : (
                    'No verified archive'
                  )}
                </td>
                <td className="px-3 py-3">
                  {receipt ? display(receipt.retainUntil) : `${display(payload?.backupRetentionDays)} days requested`}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  </section>
);
