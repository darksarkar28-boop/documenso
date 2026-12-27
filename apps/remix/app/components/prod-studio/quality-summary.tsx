import { isRecordObject, type StudioRecord } from './studio-state';

const count = (items: unknown) => (Array.isArray(items) ? items.length : '—');

export const QualitySummary = ({ records }: { records: readonly StudioRecord[] }) => (
  <section aria-label="Quality reports" className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
    <h3 className="font-semibold text-base">Quality reports</h3>
    <p className="text-muted-foreground text-sm">
      A signature covers the original CI report. A later status change or waiver is an administrator decision.
    </p>
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead>
          <tr className="border-border border-b text-muted-foreground">
            {[
              'Suite and revision',
              'Source',
              'Current status',
              'Changed / removed',
              'Isolation failures',
              'P95 / ceiling',
            ].map((label) => (
              <th key={label} className="px-3 py-2" scope="col">
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {records.map(({ id, status, payload }) => {
            const drift = isRecordObject(payload?.driftReport) ? payload.driftReport : {};
            const verified = payload?.provenanceVerified === true;
            const commit = typeof payload?.commitSha === 'string' ? payload.commitSha : '';
            return (
              <tr key={id} className="border-border border-b last:border-b-0">
                <th scope="row" className="px-3 py-3 font-medium">
                  {typeof payload?.suiteName === 'string' ? payload.suiteName : 'Unknown suite'}
                  <code title={commit} className="block text-muted-foreground text-xs">
                    {commit.slice(0, 12)}
                  </code>
                </th>
                <td className="px-3 py-3">{verified ? 'Verified signature' : 'Unverified source'}</td>
                <td className="px-3 py-3">{!verified && status === 'PASSED' ? 'UNVERIFIED' : status}</td>
                <td className="px-3 py-3 tabular-nums">
                  {count(drift.hashChanges)} / {count(drift.breakingRemovals)}
                </td>
                <td className="px-3 py-3 tabular-nums">{count(payload?.idorFailures)}</td>
                <td className="whitespace-nowrap px-3 py-3 tabular-nums">
                  {typeof payload?.p95LatencyMs === 'number' && typeof payload?.slaCeilingMs === 'number'
                    ? `${payload.p95LatencyMs} ms / ${payload.slaCeilingMs} ms`
                    : '—'}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  </section>
);
