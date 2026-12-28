import { createHash } from 'node:crypto';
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

export function r38Provider(env: Record<string, string | undefined>): PlacementProvider | undefined {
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
  return {
    async suggest({ tenantId, documentId, actorId, idempotencyKey, tokens }) {
      const requestId = createHash('sha256')
        .update(JSON.stringify([tenantId, documentId, actorId, idempotencyKey, tokens]))
        .digest('hex');
      const res = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key, 'idempotency-key': requestId },
        signal: AbortSignal.timeout(1500),
        body: JSON.stringify({ version: 1, requestId, tenantId, documentId, actorId, tokens }),
      });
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
        value.suggestions.some((item) => item.index >= tokens.length)
      ) {
        throw new Error('Unbound R38 response');
      }
      return value.suggestions;
    },
  };
}
