import { randomUUID } from 'node:crypto';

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

export function r07Sink(env: Environment): AlertSink | undefined {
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
  return {
    async send(alert) {
      const body = JSON.stringify(alert);
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await fetch(destination, {
          method: 'POST',
          redirect: 'manual',
          signal: AbortSignal.timeout(1200),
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
        if (response && response.status < 500 && response.status !== 408) {
          break;
        }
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
