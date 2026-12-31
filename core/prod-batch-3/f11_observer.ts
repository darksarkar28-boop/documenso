import { randomBytes, randomInt } from 'node:crypto';
import { hmacSha256Hex } from '../prod-batch-1/shared_primitives';

import { type AlertReason, alertDispatcher, r07Sink } from './f11_alerts';
import { collector, retainPriority, sendSpans } from './f11_priority';
import { reserveSpan, samplingDivisor } from './f11_sampling';

type Environment = Record<string, string | undefined>;
type Sample = { duration: number; status: number };
type Window = {
  nextSample: number;
  alertsSent: number;
  alertsFailed: number;
  alertsDropped: number;
  recent: Sample[];
  exported: number;
  failed: number;
  skipped: number;
  retained: number;
  storageFailures: number;
  updated: number;
};
type Queued = { tenantRef: string; important: boolean; window: Window; span: Record<string, unknown> };

const createWindow = (): Window => ({
  nextSample: 0,
  alertsSent: 0,
  alertsFailed: 0,
  alertsDropped: 0,
  recent: [],
  exported: 0,
  failed: 0,
  skipped: 0,
  retained: 0,
  storageFailures: 0,
  updated: 0,
});
const exportBatchSize = 128;

export const createObserver = (env: Environment, secret: () => string) => {
  const endpoint = collector(env);
  const sink = r07Sink(env);
  const notify = alertDispatcher(sink);
  // Derive once per active tenant. Discard the cache on signing-key
  // rotation and never copy the raw map key into a span or alert.
  const windows = new Map<string, { id: string; window: Window }>();
  let generation: string | undefined;
  let mostRecent: string | undefined;
  function find(tenant: string, record: boolean) {
    const signingKey = secret();
    if (generation !== signingKey) {
      windows.clear();
      mostRecent = undefined;
      generation = signingKey;
    }
    const saved = windows.get(tenant);
    const entry = saved ?? { id: hmacSha256Hex(`studio:telemetry:v1:${tenant}`, signingKey), window: createWindow() };
    if (record && mostRecent !== tenant) {
      mostRecent = tenant;
      windows.delete(tenant);
      if (windows.size >= 128) {
        const oldest = windows.keys().next().value;
        if (oldest !== undefined) {
          windows.delete(oldest);
        }
      }
      windows.set(tenant, entry);
    }
    return entry;
  }
  const queue: Queued[] = [];
  const pending = new Set<Promise<unknown>>();
  const track = (work?: Promise<unknown>) => {
    if (work !== undefined) {
      pending.add(work);
      void work.then(
        () => pending.delete(work),
        () => pending.delete(work),
      );
    }
  };
  const persist = async (items: Queued[]) => {
    if (!items.length) {
      return;
    }
    try {
      await retainPriority(items.map(({ tenantRef, span }) => ({ tenantRef, span })));
      for (const item of items) {
        item.window.retained++;
      }
    } catch {
      for (const item of items) {
        item.window.storageFailures++;
      }
    }
  };
  let flushing = false;
  let scheduled: ReturnType<typeof setTimeout> | undefined;

  // The exporter never holds up an authenticated request or retains its body.
  const flush = async () => {
    if (!endpoint || flushing) {
      return;
    }
    flushing = true;
    try {
      while (queue.length) {
        const batch = queue.splice(0, exportBatchSize);
        const success = await sendSpans(
          endpoint,
          batch.map((item) => item.span),
        );
        if (!success) {
          await persist(batch.filter((item) => item.important));
        }
        for (const item of batch) {
          if (success) {
            item.window.exported++;
          } else {
            item.window.failed++;
          }
        }
      }
    } finally {
      flushing = false;
    }
  };

  const observe = (tenant: string, method: string, status: number, duration: number, windowBreach?: AlertReason) => {
    const { id, window } = find(tenant, true);
    const now = Date.now();
    window.updated = now;
    window.recent[window.nextSample] = { duration, status };
    window.nextSample = (window.nextSample + 1) % 256;
    const reason = windowBreach ?? (status >= 500 ? 'service-error' : duration >= 1000 ? 'slow-request' : undefined);
    if (reason) {
      track(notify(id, reason, status, duration, window));
    }
    if (!endpoint) {
      return;
    }
    const breach = Boolean(reason);
    const important = breach || status >= 400;
    if (!important && randomInt(samplingDivisor(queue.length)) !== 0) {
      window.skipped++;
      return;
    }
    const reserved = reserveSpan(queue, { important, window });
    if (!reserved && !important) {
      return;
    }
    const end = BigInt(now) * 1000000n;
    const start = end - BigInt(Math.round(duration * 1e6));
    // The two OTLP identifiers occupy disjoint bytes of a single random draw.
    const ids = randomBytes(24).toString('hex');
    const item: Queued = {
      tenantRef: id,
      important,
      window,
      span: {
        traceId: ids.slice(0, 32),
        spanId: ids.slice(32),
        kind: 2,
        name: 'studio.telemetry.request',
        startTimeUnixNano: String(start),
        endTimeUnixNano: String(end),
        attributes: [
          { key: 'studio.tenant', value: { stringValue: id } },
          { key: 'http.request.method', value: { stringValue: method } },
          { key: 'http.response.status_code', value: { intValue: String(status) } },
        ],
        status: { code: status >= 500 ? 2 : 0 },
        events: reason
          ? [
              {
                name: 'studio.slo.breach',
                timeUnixNano: String(end),
                attributes: [{ key: 'studio.alert.reason', value: { stringValue: reason } }],
              },
            ]
          : [],
      },
    };
    if (!reserved) {
      track(persist([item]));
      return;
    }
    queue.push(item);
    if (!flushing) {
      if (queue.length >= exportBatchSize) {
        clearTimeout(scheduled);
        scheduled = undefined;
        track(flush());
      } else if (!scheduled) {
        // Coalesce sparse samples without delaying the observed request.
        scheduled = setTimeout(() => {
          scheduled = undefined;
          track(flush());
        }, 25);
      }
    }
  };

  const snapshot = (tenant: string) => {
    const { window } = find(tenant, false);
    const times = window.recent.map((sample) => sample.duration).sort((a, b) => a - b);
    const percentile = (p: number) => Math.round((times[Math.ceil(times.length * p) - 1] ?? 0) * 100) / 100;
    return {
      samples: times.length,
      alerts: !sink ? 'disabled' : window.alertsFailed ? 'degraded' : 'enabled',
      alertsSent: window.alertsSent,
      alertsFailed: window.alertsFailed,
      alertsDropped: window.alertsDropped,
      burnRate: times.length
        ? Math.round((window.recent.filter((s) => s.status >= 500).length * 10000) / times.length) / 10
        : 0,
      p95: percentile(0.95),
      p99: percentile(0.99),
      errors: window.recent.filter((sample) => sample.status >= 500).length,
      clientErrors: window.recent.filter((sample) => sample.status >= 400 && sample.status < 500).length,
      slow: window.recent.filter((sample) => sample.duration >= 1000).length,
      exporter: !endpoint ? 'disabled' : window.failed ? 'degraded' : 'enabled',
      accepted: window.exported,
      failed: window.failed,
      unsampled: window.skipped,
      retained: window.retained,
      storageFailures: window.storageFailures,
      updatedAt: window.updated ? new Date(window.updated).toISOString() : null,
    };
  };
  // After admission stops, flush sparse batches and include overflow writes
  // and alert retries in the completion boundary.
  const drain = async () => {
    clearTimeout(scheduled);
    scheduled = undefined;
    if (!flushing && queue.length) {
      track(flush());
    }
    await Promise.all([...pending]);
  };
  return { observe, snapshot, drain };
};
