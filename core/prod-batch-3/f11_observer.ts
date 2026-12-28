import { randomBytes, randomInt } from 'node:crypto';
import { hmacSha256Hex } from '../prod-batch-1/shared_primitives';

import { type AlertReason, alertDispatcher, r07Sink } from './f11_alerts';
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
  updated: number;
};
type Queued = { important: boolean; window: Window; span: Record<string, unknown> };

const collector = (env: Environment) => {
  if (env.DOCUMENSO_DISABLE_TELEMETRY === 'true' || env.DOCUMENSO_DISABLE_TELEMETRY === '1') {
    return;
  }
  try {
    const url = new URL(env.DOCUMENSO_STUDIO_OTLP_ORIGIN ?? '');
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
      return;
    }
    if (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1')) {
      return new URL('/v1/traces', url);
    }
  } catch {
    return;
  }
};
const createWindow = (): Window => ({
  nextSample: 0,
  alertsSent: 0,
  alertsFailed: 0,
  alertsDropped: 0,
  recent: [],
  exported: 0,
  failed: 0,
  skipped: 0,
  updated: 0,
});
const shortId = (bytes: number) => randomBytes(bytes).toString('hex');

export const createObserver = (env: Environment, secret: () => string) => {
  const endpoint = collector(env);
  const sink = r07Sink(env);
  const notify = alertDispatcher(sink);
  // Derive once per active tenant. Discard the cache on signing-key
  // rotation and never copy the raw map key into a span or alert.
  const windows = new Map<string, { id: string; window: Window }>();
  let generation: string | undefined;
  function find(tenant: string, record: boolean) {
    const signingKey = secret();
    if (generation !== signingKey) {
      windows.clear();
      generation = signingKey;
    }
    const saved = windows.get(tenant);
    const entry = saved ?? { id: hmacSha256Hex(`studio:telemetry:v1:${tenant}`, signingKey), window: createWindow() };
    if (record) {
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
        const batch = queue.splice(0, 32);
        let success = false;
        try {
          const response = await fetch(endpoint, {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.timeout(2000),
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              resourceSpans: [
                {
                  resource: { attributes: [{ key: 'service.name', value: { stringValue: 'documenso-studio' } }] },
                  scopeSpans: [{ scope: { name: 'documenso.f11' }, spans: batch.map((item) => item.span) }],
                },
              ],
            }),
          });
          if (response.status === 200) {
            const result: unknown = await response.json();
            success = Boolean(
              result &&
                typeof result === 'object' &&
                (!('partialSuccess' in result) ||
                  Number((result.partialSuccess as { rejectedSpans?: unknown })?.rejectedSpans ?? 0) === 0),
            );
          } else {
            await response.body?.cancel();
          }
        } catch {
          success = false;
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
      notify(id, reason, status, duration, window);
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
    if (!reserveSpan(queue, { important, window })) {
      return;
    }
    const end = BigInt(now) * 1000000n;
    const start = end - BigInt(Math.round(duration * 1e6));
    queue.push({
      important,
      window,
      span: {
        traceId: shortId(16),
        spanId: shortId(8),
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
        events: breach ? [{ name: 'studio.slo.breach', timeUnixNano: String(end) }] : [],
      },
    });
    if (!flushing) {
      if (queue.length >= 32) {
        clearTimeout(scheduled);
        scheduled = undefined;
        void flush();
      } else if (!scheduled) {
        // Coalesce sparse samples without delaying the observed request.
        scheduled = setTimeout(() => {
          scheduled = undefined;
          void flush();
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
      updatedAt: window.updated ? new Date(window.updated).toISOString() : null,
    };
  };
  return { observe, snapshot };
};
