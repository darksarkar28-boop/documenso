import { createHmac, randomUUID } from 'node:crypto';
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

export function r38FieldScorer(env: Record<string, string | undefined>): FieldScorer | undefined {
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
  return {
    tenantKey(tenant) {
      return createHmac('sha256', token).update('R33-F04/').update(tenant).digest('hex');
    },
    async score(input) {
      const response = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(scoringDeadlineMs),
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(input),
      });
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
