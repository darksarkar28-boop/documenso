import { createHmac, timingSafeEqual } from 'node:crypto';
import { setTimeout as backoff } from 'node:timers/promises';
import { prisma } from '@documenso/prisma';
import { Prisma } from '@prisma/client';
import { buildSchema, execute, parse, type SelectionSetNode, validate } from 'graphql';
import { z } from 'zod';
import { canReadFormulaPair } from '../prod-foundation/envelope-binding';
import type { ProdPrincipal } from '../prod-foundation/prod_auth_guard';
import type { F06PayloadState } from './f06_dynamic_fields';

const identifier = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => !value.includes('\0'));
const filters = z
  .object({
    documentId: identifier,
    templateId: identifier,
    status: z.enum(['PLANNED', 'EVALUATED', 'LOCKED', 'ARCHIVED']).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
    after: z.string().max(1024).optional(),
  })
  .strict();
type Row = {
  id: string;
  version: number;
  status: string;
  fields: F06PayloadState['evaluatedFields'];
  ranks: F06PayloadState['reciprocalRankScores'];
};
type Projection = Omit<Row, 'fields' | 'ranks'> & {
  fields: string | null;
  ranks: string | null;
};
const validKey = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 64;

// JSONB projections bypass Prisma's type checks. In particular, a string "false"
// is truthy in JavaScript and must never make a hidden field visible.
const validProjection = ({ id, status, version, fields, ranks }: Row) =>
  typeof id === 'string' &&
  id.length > 0 &&
  id.length <= 128 &&
  ['PLANNED', 'EVALUATED', 'LOCKED', 'ARCHIVED'].includes(status) &&
  Number.isSafeInteger(version) &&
  version > 0 &&
  Array.isArray(fields) &&
  fields.length <= 64 &&
  fields.every(
    (field) =>
      field !== null &&
      validKey(field.key) &&
      (field.visible === true ? Number.isFinite(field.value) : field.visible === false && field.value === null),
  ) &&
  new Set(fields.map((field) => field.key)).size === fields.length &&
  Array.isArray(ranks) &&
  ranks.length <= 64 &&
  ranks.every(
    (rank) => rank !== null && validKey(rank.fieldKey) && Number.isFinite(rank.rrfScore) && rank.rrfScore >= 0,
  ) &&
  new Set(ranks.map((rank) => rank.fieldKey)).size === ranks.length;

type Context = { principal: ProdPrincipal; secret: string; policy?: QueryPolicy };
export interface QueryPolicy {
  bitmap(principal: ProdPrincipal, ids: string[]): Promise<number>;
}
// A read decision contains only the request identifiers and a two-bit bitmap.
// Bound the decoded bytes as well as the wall time, including streamed replies.
const policyReplyLimit = 16 * 1024;
const readDecision = async (res: Response): Promise<unknown> => {
  if (
    !res.ok ||
    !res.body ||
    res.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json' ||
    Number(res.headers.get('content-length')) > policyReplyLimit
  ) {
    await res.body?.cancel();
    throw new Error('Invalid policy response');
  }
  const reader = res.body.getReader();
  const bytes = new Uint8Array(policyReplyLimit);
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      if (length + chunk.value.length > policyReplyLimit) {
        throw new Error('Policy response exceeds size limit');
      }
      bytes.set(chunk.value, length);
      length += chunk.value.length;
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)));
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
};

export const queryPolicy = (
  env: Record<string, string | undefined>,
  now: () => number = Date.now,
): QueryPolicy | undefined => {
  const endpoint = env.DOCUMENSO_F06_POLICY_URL;
  const key = env.DOCUMENSO_F06_POLICY_TOKEN;
  if (!endpoint && !key) {
    return;
  }
  if (
    !endpoint ||
    !key ||
    !/^[!-~]{32,512}$/.test(key) ||
    key === env.DOCUMENSO_PROD_SIGNING_SECRET ||
    key === env.NEXTAUTH_SECRET
  ) {
    throw Error('Invalid query policy configuration');
  }
  const url = new URL(endpoint);
  if (
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1'))
  ) {
    throw Error('Invalid query policy endpoint');
  }
  type Circuit = { failures: number[]; retryAt: number; probing: boolean };
  const circuits = new Map<string, Circuit>();
  const failed = (tenantId: string) => {
    const time = now();
    const circuit: Circuit = circuits.get(tenantId) ?? { failures: [], retryAt: 0, probing: false };
    if (circuit.retryAt) {
      return;
    }
    circuit.failures = circuit.failures.filter((at) => time - at < 30000);
    circuit.failures.push(time);
    if (circuit.failures.length >= 5) {
      circuit.retryAt = time + 15000;
    }
    circuits.delete(tenantId);
    if (circuits.size >= 1024) {
      const oldest = circuits.keys().next().value;
      if (oldest !== undefined) {
        circuits.delete(oldest);
      }
    }
    circuits.set(tenantId, circuit);
  };
  return {
    async bitmap({ tenantId, actorId }, ids) {
      const circuit = circuits.get(tenantId);
      if (circuit?.retryAt && (circuit.probing || now() < circuit.retryAt)) {
        throw new Error('R22 policy circuit open');
      }
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const request = (async () => {
          if (circuit?.retryAt) {
            circuit.probing = true;
            try {
              const probe = await fetch(new URL('/healthz', url), {
                signal: controller.signal,
                redirect: 'error',
                cache: 'no-store',
              });
              await probe.body?.cancel();
              if (!probe.ok || controller.signal.aborted) {
                throw new Error('R22 policy probe failed');
              }
              circuits.delete(tenantId);
            } finally {
              circuit.probing = false;
              circuit.retryAt = now() + 15000;
            }
          }
          const body = JSON.stringify({ tenantId, actorId, ids, permission: 'read' });
          const send = () =>
            fetch(url, {
              method: 'POST',
              redirect: 'error',
              headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
              body,
              signal: controller.signal,
            });
          let res = await send();
          for (let retry = 0; retry < 3 && (res.status === 429 || res.status >= 500); retry++) {
            const delay = res.headers.get('retry-after');
            if (delay !== null && delay !== '0') {
              break;
            }
            await res.body?.cancel();
            await backoff(5 * 2 ** retry + Math.floor(Math.random() * 5), undefined, { signal: controller.signal });
            res = await send();
          }
          const reply = z
            .object({
              tenantId: z.literal(tenantId),
              actorId: z.literal(actorId),
              ids: z.tuple([z.literal(ids[0]), z.literal(ids[1])]),
              bitmap: z.number().int().min(0).max(3),
            })
            .strict()
            .parse(await readDecision(res));
          return reply.bitmap;
        })();
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error('R22 policy deadline exceeded'));
          }, 300);
        });
        return await Promise.race([request, deadline]);
      } catch (error) {
        failed(tenantId);
        throw error;
      } finally {
        if (timer) {
          clearTimeout(timer);
        }
        controller.abort();
      }
    },
  };
};
export class QueryError extends Error {
  constructor(readonly status: 400 | 404 | 503) {
    super('Query unavailable');
  }
}
export async function queryPlans(input: unknown, { principal, secret, policy }: Context) {
  const parsed = filters.safeParse(input);
  if (!parsed.success) {
    throw new QueryError(400);
  }
  const { documentId, templateId, limit, status, after } = parsed.data;
  const binding = JSON.stringify([
    'F06/query/v1',
    principal.tenantId,
    principal.actorId,
    documentId,
    templateId,
    status,
  ]);
  const sign = (id: string) => createHmac('sha256', secret).update(binding).update(id).digest();
  let last = '';
  if (after !== undefined) {
    const parts = after.split('.');
    const mac = Buffer.from(parts[1] ?? '', 'base64url');
    if (
      parts.length !== 2 ||
      mac.length !== 32 ||
      !timingSafeEqual(mac, sign(parts[0])) ||
      mac.toString('base64url') !== parts[1]
    ) {
      throw new QueryError(400);
    }
    last = Buffer.from(parts[0], 'base64url').toString();
  }
  // Intersection happens before the indexed scan. Remote grants can only narrow local access.
  const local = await canReadFormulaPair(principal, documentId, templateId);
  if (!local) {
    throw new QueryError(404);
  }
  const scope = policy
    ? await policy.bitmap(principal, [documentId, templateId]).catch(() => {
        throw new QueryError(503);
      })
    : 3;
  // A membership can disappear during a remote decision or a retry.
  // Never let a late allow override a local revocation.
  if (scope !== 3 || (policy && !(await canReadFormulaPair(principal, documentId, templateId)))) {
    throw new QueryError(404);
  }
  const rows = await prisma.$transaction(async (tx) => {
    // A single index scan with no parallel workers and small spillable work areas.
    await tx.$queryRaw`SELECT
      set_config('work_mem','8MB',true),
      set_config('hash_mem_multiplier','1',true),
      set_config('jit','off',true),
      set_config('max_parallel_workers_per_gather','0',true),
      set_config('statement_timeout','3s',true)`;
    return tx.$queryRaw<Projection[]>`
   SELECT CASE WHEN octet_length(id)<=128 THEN id END AS id,
     CASE WHEN octet_length(status)<=16 THEN status END AS status,version,
     CASE WHEN jsonb_typeof(payload_json->'evaluatedFields')='array' THEN
       CASE WHEN jsonb_array_length(payload_json->'evaluatedFields') <= 64 THEN
         CASE WHEN octet_length((payload_json->'evaluatedFields')::text) <= 65536
           THEN (payload_json->'evaluatedFields')::text END END END AS fields,
     CASE WHEN jsonb_typeof(payload_json->'reciprocalRankScores')='array' THEN
       CASE WHEN jsonb_array_length(payload_json->'reciprocalRankScores') <= 64 THEN
         CASE WHEN octet_length((payload_json->'reciprocalRankScores')::text) <= 65536
           THEN (payload_json->'reciprocalRankScores')::text END END END AS ranks
   FROM documenso_core_f06_state_f06
   WHERE tenant_id=${principal.tenantId} AND deleted_at IS NULL
   AND payload_json->>'documentId'=${documentId} AND payload_json->>'templateId'=${templateId}
   AND id>${last} ${status ? Prisma.sql`AND status=${status}` : Prisma.empty}
   ORDER BY documenso_core_f06_state_f06.id ASC LIMIT ${limit + 1}`;
  });
  // Keep bounded projections as text across the Prisma bridge. Decode only
  // one pair at a time, including the lookahead row, before issuing a cursor.
  const items = [];
  for (const { id, status, version, fields: fieldText, ranks: rankText } of rows) {
    if (typeof fieldText !== 'string' || typeof rankText !== 'string') {
      throw new QueryError(503);
    }
    let fields: Row['fields'];
    let ranks: Row['ranks'];
    try {
      fields = JSON.parse(fieldText);
      ranks = JSON.parse(rankText);
    } catch {
      throw new QueryError(503);
    }
    if (!validProjection({ id, status, version, fields, ranks })) {
      throw new QueryError(503);
    }
    if (items.length === limit) {
      continue;
    }
    const scores = new Map<string, number>();
    for (const rank of ranks) {
      scores.set(rank.fieldKey, rank.rrfScore);
    }
    items.push({
      id,
      status,
      version,
      fields: fields
        .filter((x) => x.visible)
        .map(({ key, value }) => ({ key, value, score: scores.get(key) ?? 0 }))
        .sort((a, b) => b.score - a.score || a.key.localeCompare(b.key)),
    });
  }
  const encoded = Buffer.from(items.at(-1)?.id ?? '').toString('base64url');
  return { items, next: rows.length > limit ? encoded + '.' + sign(encoded).toString('base64url') : null };
}
const schema = buildSchema(`
 type Field {key:String!,value:Float,score:Float!}
 type Plan {id:ID!,version:Int!,status:String!,fields:[Field!]!}
 type Page {items:[Plan!]!,next:String}
 type Query {plans(documentId:ID!,templateId:ID!,status:String,limit:Int,after:String):Page!}
`);
// Nested aliases can multiply one page of 3,200 fields many times before
// serialization. Budget the selections before resolving any database rows.
function boundedSelection(set: SelectionSetNode): boolean {
  const names = new Set<string>();
  for (const field of set.selections) {
    if (field.kind !== 'Field' || names.has(field.name.value) || (field.alias?.value.length ?? 0) > 64) {
      return false;
    }
    names.add(field.name.value);
    if (field.selectionSet && !boundedSelection(field.selectionSet)) {
      return false;
    }
  }
  return true;
}

export async function graphqlPlans(source: string, context: Context) {
  if (!source || source.length > 4096) {
    throw new QueryError(400);
  }
  let doc;
  try {
    doc = parse(source, { maxTokens: 180 });
  } catch {
    throw new QueryError(400);
  }
  const op = doc.definitions[0];
  if (
    doc.definitions.length !== 1 ||
    op.kind !== 'OperationDefinition' ||
    op.operation !== 'query' ||
    op.selectionSet.selections.length !== 1 ||
    op.selectionSet.selections[0].kind !== 'Field' ||
    op.selectionSet.selections[0].name.value !== 'plans' ||
    !boundedSelection(op.selectionSet) ||
    validate(schema, doc).length
  ) {
    throw new QueryError(400);
  }
  const result = await execute({
    schema,
    document: doc,
    rootValue: { plans: (input: unknown) => queryPlans(input, context) },
  });
  if (result.errors) {
    throw result.errors[0].originalError ?? new QueryError(400);
  }
  return { data: result.data };
}
