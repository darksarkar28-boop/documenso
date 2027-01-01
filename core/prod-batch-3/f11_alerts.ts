import { randomUUID } from 'node:crypto';
import { setTimeout as backoff } from 'node:timers/promises';

type Environment = Record<string, string | undefined>;
export type AlertReason = 'service-error' | 'slow-request' | 'usage-anomaly' | 'slo-breach';
export type StudioAlert = {
  version: 1;
  id: string;
  tenantRef: string;
  at: string;
  reason: AlertReason;
  durationMs: number;
  status: number;
};

export interface AlertSink {
  send(alert: StudioAlert): Promise<void>;
}

export function r07Sink(env: Environment, now: () => number = Date.now): AlertSink | undefined {
  if (['true', '1'].includes(env.DOCUMENSO_DISABLE_TELEMETRY ?? '')) {
    return;
  }
  const url = env.DOCUMENSO_R07_ALERT_URL;
  const token = env.DOCUMENSO_R07_ALERT_TOKEN;
  if (!url && !token) {
    return;
  }
  if (
    !url ||
    !token ||
    !/^[\x21-\x7e]{32,512}$/.test(token) ||
    [env.DOCUMENSO_PROD_SIGNING_SECRET, env.NEXTAUTH_SECRET].includes(token)
  ) {
    throw new Error('Invalid R07 alert credentials');
  }
  const destination = new URL(url);
  if (
    destination.username ||
    destination.password ||
    destination.search ||
    destination.hash ||
    !(destination.protocol === 'https:' || (destination.protocol === 'http:' && destination.hostname === '127.0.0.1'))
  ) {
    throw new Error('Invalid R07 alert URL');
  }
  type Circuit = { failures: number[]; recoverAt: number; probing: boolean };
  const circuits = new Map<string, Circuit>();
  return {
    async send(alert) {
      const deadline = AbortSignal.timeout(5000);
      const previous = circuits.get(alert.tenantRef);
      if (previous?.recoverAt) {
        if (previous.probing || now() < previous.recoverAt) {
          throw new Error('R07 alert circuit open');
        }
        previous.probing = true;
        try {
          const health = await fetch(new URL('/healthz', destination), {
            signal: AbortSignal.any([deadline, AbortSignal.timeout(1200)]),
            redirect: 'error',
            cache: 'no-store',
          });
          await health.body?.cancel();
          if (!health.ok) {
            throw new Error('R07 probe rejected');
          }
          circuits.delete(alert.tenantRef);
        } finally {
          previous.probing = false;
          previous.recoverAt = now() + 15000;
        }
      }
      const body = JSON.stringify(alert);
      for (let attempt = 0; attempt < 4; attempt++) {
        const response = await fetch(destination, {
          method: 'POST',
          redirect: 'manual',
          signal: AbortSignal.any([deadline, AbortSignal.timeout(1200)]),
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            'idempotency-key': alert.id,
          },
          body,
        }).catch(() => undefined);
        await response?.body?.cancel().catch(() => undefined);
        if (response?.ok) {
          return;
        }
        if (response && response.status < 500 && response.status !== 408 && response.status !== 429) {
          throw new Error('R07 alert rejected');
        }
        const delay = response?.headers.get('retry-after');
        if (attempt === 3 || deadline.aborted || (delay && delay !== '0')) {
          break;
        }
        await backoff(10 * 2 ** attempt + Math.floor(Math.random() * 10), undefined, { signal: deadline }).catch(
          () => undefined,
        );
        if (deadline.aborted) {
          break;
        }
      }
      // Count logical failures, never the individual delivery attempts.
      const time = now();
      const state: Circuit = circuits.get(alert.tenantRef) ?? { failures: [], recoverAt: 0, probing: false };
      if (!state.recoverAt) {
        state.failures = state.failures.filter((value) => time - value < 30000);
        state.failures.push(time);
        if (state.failures.length >= 5) {
          state.recoverAt = time + 15000;
        }
        circuits.delete(alert.tenantRef);
        if (circuits.size >= 1024) {
          const oldest = circuits.keys().next().value;
          if (oldest !== undefined) {
            circuits.delete(oldest);
          }
        }
        circuits.set(alert.tenantRef, state);
      }
      throw new Error('R07 alert not accepted');
    },
  };
}

// Keep delivery outside the request path. Account for load shedding explicitly.
export function alertDispatcher(sink: AlertSink | undefined) {
  const active = new Set<string>();
  return (
    tenantRef: string,
    reason: AlertReason,
    status: number,
    durationMs: number,
    counters: { alertsSent: number; alertsFailed: number; alertsDropped: number },
  ) => {
    if (!sink) {
      return;
    }
    const key = `${tenantRef}/${reason}`;
    if (active.has(key) || active.size >= 32) {
      counters.alertsDropped++;
      return;
    }
    active.add(key);
    const alert: StudioAlert = {
      version: 1,
      id: randomUUID(),
      at: new Date().toISOString(),
      tenantRef,
      reason,
      status,
      durationMs: Math.round(durationMs),
    };
    return Promise.resolve()
      .then(() => sink.send(alert))
      .then(
        () => {
          counters.alertsSent++;
        },
        () => {
          counters.alertsFailed++;
        },
      )
      .finally(() => active.delete(key));
  };
}
