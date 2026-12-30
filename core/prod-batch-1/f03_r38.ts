import { createHash } from 'node:crypto';
import { setTimeout as backoff } from 'node:timers/promises';
import { z } from 'zod';
import type { F03OcrToken } from './f03_auto_fields';

const suggestion = z
  .object({
    index: z.number().int().min(0),
    fieldType: z.enum(['SIGNATURE', 'DATE', 'INITIALS', 'NAME', 'EMAIL']),
    confidence: z.number().min(0).max(1),
  })
  .strict();
const result = z
  .object({ version: z.literal(1), requestId: z.string(), suggestions: z.array(suggestion).max(500) })
  .strict();
export type Suggestion = z.infer<typeof suggestion>;
type Request = { tenantId: string; documentId: string; actorId: string; idempotencyKey: string; tokens: F03OcrToken[] };
export interface PlacementProvider {
  suggest(input: Request): Promise<Suggestion[]>;
}

export function r38Provider(env: Record<string, string | undefined>, now = Date.now): PlacementProvider | undefined {
  const endpoint = env.DOCUMENSO_R38_ENDPOINT,
    key = env.DOCUMENSO_R38_TOKEN;
  if (!endpoint && !key) {
    return;
  }
  if (
    !endpoint ||
    !key ||
    key.trim().length < 32 ||
    key === env.DOCUMENSO_PROD_SIGNING_SECRET ||
    key === env.NEXTAUTH_SECRET
  ) {
    throw new Error('Configure a dedicated R38 credential');
  }
  const url = new URL(endpoint);
  if (
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1'))
  ) {
    throw new Error('Invalid R38 endpoint');
  }
  const failures = new Map<string, { times: number[]; probeAt: number }>();
  const failed = (tenantId: string) => {
    const current = now();
    const previous = failures.get(tenantId);
    const times = (previous?.times ?? []).filter((time) => current - time < 30000).slice(-4);
    times.push(current);
    if (!previous && failures.size >= 1024) {
      const oldest = failures.keys().next().value;
      if (oldest !== undefined) {
        failures.delete(oldest);
      }
    }
    failures.set(tenantId, { times, probeAt: times.length >= 5 || previous?.probeAt ? current + 15000 : 0 });
  };
  const request = async (requestId: string, body: string, signal: AbortSignal) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const response = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key, 'idempotency-key': requestId },
        signal,
        body,
      });
      if (response.status !== 429 && response.status < 500) {
        return response;
      }
      await response.body?.cancel();
      const retryAfter = response.headers.get('retry-after');
      // A provider backoff beyond the shared 300 ms deadline means local fallback.
      if (attempt === 3 || (retryAfter !== null && retryAfter !== '0')) {
        break;
      }
      await backoff(2 ** attempt * 5 + Math.floor(Math.random() * 5), undefined, { signal });
    }
    throw new Error('R38 unavailable');
  };
  const decode = async (res: Response, requestId: string, tokenCount: number) => {
    if (!res.ok || res.headers.get('content-type')?.split(';')[0] !== 'application/json' || !res.body) {
      await res.body?.cancel();
      throw new Error('Invalid R38 response');
    }
    const chunks: Uint8Array[] = [];
    let count = 0;
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { value: chunk, done } = await reader.read();
        if (done) {
          break;
        }
        count += chunk.length;
        if (count > 65536) {
          await reader.cancel();
          throw new Error('R38 response exceeds limit');
        }
        chunks.push(chunk);
      }
    } finally {
      reader.releaseLock();
    }
    const value = result.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if (
      value.requestId !== requestId ||
      new Set(value.suggestions.map((item) => item.index)).size !== value.suggestions.length ||
      value.suggestions.some((item) => item.index >= tokenCount)
    ) {
      throw new Error('Unbound R38 response');
    }
    return value.suggestions;
  };
  return {
    async suggest({ tenantId, documentId, actorId, idempotencyKey, tokens }) {
      const signal = AbortSignal.timeout(300);
      const requestId = createHash('sha256')
        .update(JSON.stringify([tenantId, documentId, actorId, idempotencyKey, tokens]))
        .digest('hex');
      const body = JSON.stringify({ version: 1, requestId, tenantId, documentId, actorId, tokens });
      const state = failures.get(tenantId);
      const probing = Boolean(state?.probeAt);
      if (state?.probeAt && now() < state.probeAt) {
        throw new Error('R38 circuit open');
      }
      try {
        if (state && probing) {
          // Reserve the probe before yielding. No token or document leaves the worker.
          state.probeAt = now() + 15000;
          const health = await fetch(new URL('/healthz', url), { redirect: 'error', signal });
          await health.body?.cancel();
          if (!health.ok) {
            throw new Error('R38 circuit open');
          }
        }
        const res = await request(requestId, body, signal);
        const suggestions = await decode(res, requestId, tokens.length);
        // A normal success must not erase failures in the rolling window,
        // or close a circuit opened by another in-flight request.
        if (probing && failures.get(tenantId) === state) {
          failures.delete(tenantId);
        }
        return suggestions;
      } catch (error) {
        if (probing || !failures.get(tenantId)?.probeAt) {
          failed(tenantId);
        }
        throw error;
      }
    },
  };
}
