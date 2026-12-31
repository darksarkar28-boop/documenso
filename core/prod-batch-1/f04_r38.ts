import { createHmac, randomUUID } from 'node:crypto';
import { setTimeout as backoff } from 'node:timers/promises';
import { z } from 'zod';
import type { F04StructuredField } from './f04_embedded_sdk';

const span = z
  .object({
    start: z.number().int().nonnegative(),
    end: z.number().int().positive(),
    confidence: z.number().min(0).max(1),
  })
  .strict();

const result = z
  .object({
    requestId: z.string(),
    tenantKey: z.string(),
    spans: z.array(span).max(50),
  })
  .strict();

export type FieldScorer = {
  score(input: { requestId: string; tenantKey: string; source: string }): Promise<unknown>;
  tenantKey(tenant: string): string;
};

export type FieldAssessment = {
  complianceScore: number;
  calibrationApplied: boolean;
  grounding?: z.infer<typeof span>[];
};

const limit = 16384;
// Leave time for local scoring and persistence within the 500 ms fallback budget.
const scoringDeadlineMs = 300;

export function r38FieldScorer(
  env: Record<string, string | undefined>,
  now: () => number = Date.now,
): FieldScorer | undefined {
  const endpoint = env.DOCUMENSO_R38_FIELDS_URL;
  const token = env.DOCUMENSO_R38_FIELDS_TOKEN;
  if (!endpoint && !token) {
    return;
  }
  if (!endpoint || !token || token.trim().length < 32 || /\s/.test(token)) {
    throw new Error('Incomplete R38 field configuration');
  }
  const url = new URL(endpoint);
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error('Invalid R38 field endpoint');
  }
  type Circuit = { failures: number[]; nextProbe: number; probing: boolean };
  const circuits = new Map<string, Circuit>();
  const cooldown = 15000;
  return {
    tenantKey(tenant) {
      return createHmac('sha256', token).update('R33-F04/').update(tenant).digest('hex');
    },
    async score(input) {
      const state = circuits.get(input.tenantKey);
      const signal = AbortSignal.timeout(scoringDeadlineMs);
      if (state?.nextProbe) {
        if (state.probing || now() < state.nextProbe) {
          throw new Error('R38 field scorer unavailable');
        }
        state.probing = true;
        try {
          const health = await fetch(new URL('/healthz', url), { signal, redirect: 'error', cache: 'no-store' });
          await health.body?.cancel();
          if (!health.ok) {
            throw new Error('R38 field scorer unavailable');
          }
          circuits.delete(input.tenantKey);
        } finally {
          state.nextProbe = now() + cooldown;
          state.probing = false;
        }
      }
      const send = () =>
        fetch(url, {
          method: 'POST',
          redirect: 'error',
          signal,
          headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
          body: JSON.stringify(input),
        });
      try {
        let response = await send();
        for (let retry = 0; retry < 3 && (response.status === 429 || response.status >= 500); retry++) {
          const delay = response.headers.get('retry-after');
          if (delay !== null && delay !== '0') {
            break;
          }
          await response.body?.cancel();
          await backoff(8 * 2 ** retry + Math.floor(Math.random() * 8), undefined, { signal });
          response = await send();
        }
        if (
          !response.ok ||
          !response.body ||
          response.headers.get('content-type')?.split(';')[0].trim() !== 'application/json' ||
          Number(response.headers.get('content-length')) > limit
        ) {
          await response.body?.cancel();
          throw new Error('Invalid R38 response');
        }
        const reader = response.body.getReader();
        const bytes = new Uint8Array(limit);
        let used = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) {
              break;
            }
            if (used + value.length > limit) {
              throw new Error('R38 response exceeds limit');
            }
            bytes.set(value, used);
            used += value.length;
          }
          return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, used)));
        } finally {
          await reader.cancel().catch(() => undefined);
        }
      } catch (error) {
        // Count a failed assessment once even after multiple transport retries.
        const time = now();
        const current: Circuit = circuits.get(input.tenantKey) ?? { failures: [], nextProbe: 0, probing: false };
        if (!current.nextProbe) {
          current.failures = current.failures.filter((at) => at > time - 30000);
          current.failures.push(time);
          if (current.failures.length >= 5) {
            current.nextProbe = time + cooldown;
          }
          circuits.delete(input.tenantKey);
          if (circuits.size >= 1024) {
            const oldest = circuits.keys().next().value;
            if (oldest !== undefined) {
              circuits.delete(oldest);
            }
          }
          circuits.set(input.tenantKey, current);
        }
        throw error;
      }
    },
  };
}

// Only score validated declarations. Signer identity, values, documents,
// origins and bearer credentials never form part of the source.
export async function assessFields(
  scorer: FieldScorer | undefined,
  tenant: string,
  fields: readonly F04StructuredField[],
  local: FieldAssessment,
): Promise<FieldAssessment> {
  const fallback = { complianceScore: local.complianceScore, calibrationApplied: local.calibrationApplied };
  if (!scorer || !fields.length) {
    return fallback;
  }
  const declarations = fields.map(({ key, type, required }) => JSON.stringify({ key, type, required }));
  const source = declarations.join('\n');
  try {
    const requestId = randomUUID(),
      tenantKey = scorer.tenantKey(tenant);
    const reply = result.parse(await scorer.score({ requestId, tenantKey, source }));
    if (reply.requestId !== requestId || reply.tenantKey !== tenantKey || reply.spans.length !== fields.length) {
      return fallback;
    }
    let offset = 0,
      total = 0;
    for (const [i, entry] of reply.spans.entries()) {
      if (
        entry.start !== offset ||
        entry.end !== offset + declarations[i].length ||
        source.slice(entry.start, entry.end) !== declarations[i]
      ) {
        return fallback;
      }
      offset = entry.end + 1;
      total += entry.confidence;
    }
    return {
      complianceScore: Number((0.6 * local.complianceScore + (0.4 * total) / fields.length).toFixed(4)),
      calibrationApplied: true,
      grounding: reply.spans,
    };
  } catch {
    return fallback;
  }
}
