import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { buildStudioRequestInit, SECONDARY_BUTTON_CLASS } from './studio-state';

const summary = z.object({
  samples: z.number(),
  alerts: z.enum(['disabled', 'enabled', 'degraded']),
  alertsSent: z.number(),
  alertsFailed: z.number(),
  alertsDropped: z.number(),
  burnRate: z.number(),
  p95: z.number(),
  p99: z.number(),
  slow: z.number(),
  errors: z.number(),
  clientErrors: z.number(),
  exporter: z.enum(['disabled', 'enabled', 'degraded']),
  accepted: z.number(),
  failed: z.number(),
  unsampled: z.number(),
});
export const ServiceHealth = ({ endpoint, tenantId }: { endpoint: string; tenantId: string }) => {
  const [data, setData] = useState<z.infer<typeof summary>>();
  const [status, setStatus] = useState<'idle' | 'loading' | 'error'>('idle');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const refresh = async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setStatus('loading');
    try {
      const response = await fetch(`${endpoint}/service-health`, {
        ...buildStudioRequestInit({ method: 'GET', tenantId }),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error('Request failed');
      }
      const result = summary.parse(await response.json());
      if (!controller.signal.aborted) {
        setData(result);
        setStatus('idle');
      }
    } catch {
      if (!controller.signal.aborted) {
        setData(undefined);
        setStatus('error');
      }
    }
  };
  return (
    <section className="rounded-lg border border-border bg-card p-4" aria-label="Measured service traffic">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-semibold">Measured API traffic</h3>
        <button
          type="button"
          className={SECONDARY_BUTTON_CLASS}
          onClick={() => void refresh()}
          disabled={status === 'loading'}
        >
          Refresh service metrics
        </button>
      </div>
      <p className="my-2 text-muted-foreground text-sm">
        Last 256 authenticated telemetry requests on this instance. Submitted trace windows are separate. Export
        counters cover this tenant’s time in the instance cache.
      </p>
      {status === 'error' && <p role="alert">Unable to load service metrics.</p>}
      {data && (
        <div aria-live="polite" className="space-y-1 text-sm tabular-nums">
          <p>
            {data.samples} requests · P95 {data.p95} ms · P99 {data.p99} ms
          </p>
          <p>
            {data.errors} server errors · {data.clientErrors} client errors · {data.slow} at or above one second
          </p>
          <p>Error budget burn at 99.9% availability · {data.burnRate}×</p>
          <p>
            R07 alerts {data.alerts} · {data.alertsSent} sent · {data.alertsFailed} failed · {data.alertsDropped}{' '}
            dropped
          </p>
          <p>
            OTLP {data.exporter} · {data.accepted} accepted · {data.failed} failed or dropped · {data.unsampled}{' '}
            unsampled
          </p>
        </div>
      )}
    </section>
  );
};
