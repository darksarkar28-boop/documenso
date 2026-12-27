import { useState } from 'react';
import { PRIMARY_BUTTON_CLASS, type StudioRecord } from './studio-state';

const inputClass = 'min-w-0 rounded-md border border-border bg-background px-3 py-2 text-sm';
const counters = [
  ['baselineP95Ms', 'Baseline P95 (ms)', 1, 0.01, 0.01],
  ['observedP95Ms', 'Observed P95 (ms)', 1, 0, 0.01],
  ['totalRequests', 'Total requests', 1, 1, 1],
  ['cacheHits', 'Cache hits', 0, 0, 1],
  ['coalescedRequests', 'Coalesced requests', 0, 0, 1],
  ['ttlSeconds', 'Reported TTL (seconds)', 60, 5, 1],
] as const;

export const BenchmarkForm = ({ busy, submit }: { busy: boolean; submit: (body: string) => Promise<void> }) => {
  const [error, setError] = useState('');
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (busy) {
          return;
        }
        const fields = new FormData(event.currentTarget);
        const routePattern = String(fields.get('routePattern') ?? '').trim();
        const numbers = Object.fromEntries(counters.map(([name]) => [name, Number(fields.get(name))]));
        if (!routePattern || /[?#]/.test(routePattern)) {
          setError('Enter a route pattern without query parameters or fragments.');
          return;
        }
        if (numbers.cacheHits > numbers.totalRequests || numbers.coalescedRequests >= numbers.totalRequests) {
          setError('Hits cannot exceed requests. Coalesced requests must be less than the total.');
          return;
        }
        setError('');
        void submit(JSON.stringify({ routePattern, cacheTier: fields.get('cacheTier'), ...numbers }));
      }}
    >
      <fieldset disabled={busy} className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <label className="flex flex-col gap-1 text-sm">
          Route pattern
          <input name="routePattern" defaultValue="/reports/:id" required maxLength={160} className={inputClass} />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Measured tier
          <select name="cacheTier" className={inputClass}>
            <option value="REDIS_LRU">Redis and local cache</option>
            <option value="HYBRID_SINGLEFLIGHT">Request coalescing</option>
            <option value="EDGE_CDN">CDN</option>
          </select>
        </label>
        {counters.map(([key, label, initial, min, step]) => (
          <label key={key} className="flex flex-col gap-1 text-sm">
            {label}
            <input
              name={key}
              type="number"
              min={min}
              step={step}
              required
              defaultValue={initial}
              max={key === 'ttlSeconds' ? 86400 : undefined}
              className={inputClass}
            />
          </label>
        ))}
      </fieldset>
      {error && (
        <p role="alert" className="mt-3 text-destructive text-sm">
          {error}
        </p>
      )}
      <div className="mt-3 flex justify-end">
        <button type="submit" className={PRIMARY_BUTTON_CLASS} disabled={busy}>
          {busy ? 'Saving…' : 'Create R33-F21 Record'}
        </button>
      </div>
    </form>
  );
};

const value = (num: unknown, suffix: string) =>
  typeof num === 'number' && Number.isFinite(num) ? `${num}${suffix}` : '—';

export const LatencyReports = ({ records }: { records: readonly StudioRecord[] }) => (
  <section aria-label="Reported latency" className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
    <h3 className="font-semibold">Reported latency</h3>
    <p className="text-muted-foreground text-sm">
      Submitted figures are unverified. To clear this record’s cached payload, choose Update, select Purge and apply the
      change.
    </p>
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead>
          <tr className="border-border border-b text-muted-foreground">
            {['Route', 'Baseline P95', 'Observed P95', 'Reduction', 'Hit rate', 'Coalesced'].map((label) => (
              <th key={label} scope="col" className="px-3 py-2">
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {records.map(({ id, payload }) => (
            <tr key={id} className="border-border border-b last:border-b-0">
              <th scope="row" className="px-3 py-2 text-left font-medium">
                {typeof payload?.routePattern === 'string' ? payload.routePattern : 'Unknown route'}
                <code className="block font-normal text-muted-foreground text-xs">{id}</code>
              </th>
              {[
                'baselineP95Ms',
                'observedP95Ms',
                'latencyReductionPct',
                'cacheHitRatePct',
                'singleflightSavingsPct',
              ].map((key) => (
                <td key={key} className="whitespace-nowrap px-3 py-2 tabular-nums">
                  {value(payload?.[key], key.endsWith('Pct') ? '%' : ' ms')}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  </section>
);
