import { setTimeout as backoff } from 'node:timers/promises';
import { z } from 'zod';
import { computePayloadHash } from '../../core/prod-batch-1/shared_primitives';
import { isFeatureEnabled } from '../../core/prod-foundation/feature-access';

export type SpiceEnvironment = Record<string, string | undefined>;
export const validZedToken = (value: string) => !value.includes(',') && /^[!-~]{1,4096}$/.test(value);
const answer = z.object({
  permissionship: z.enum([
    'PERMISSIONSHIP_HAS_PERMISSION',
    'PERMISSIONSHIP_NO_PERMISSION',
    'PERMISSIONSHIP_CONDITIONAL_PERMISSION',
  ]),
  checkedAt: z.object({
    token: z.string().refine(validZedToken),
  }),
});

// Namespacing both ends prevents equal resource IDs in different tenants from sharing a tuple.
export const spiceObject = (tenantId: string, objectType: string, id: string) => ({
  objectType,
  objectId: computePayloadHash({ tenantId, objectType, id }),
});

// Limit decoded bytes even if the gateway omits Content-Length.
async function readDecision(response: Response) {
  const limit = 16 * 1024;
  if (
    !response.ok ||
    !response.body ||
    Number(response.headers.get('content-length')) > limit ||
    response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json'
  ) {
    await response.body?.cancel();
    throw new Error('Unavailable permission response');
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      size += value.byteLength;
      if (size > limit) {
        throw new Error('Oversize permission decision');
      }
      chunks.push(Buffer.from(value));
    }
    return answer.parse(JSON.parse(Buffer.concat(chunks).toString()));
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

type Check = {
  tenantId: string;
  namespace: string;
  objectId: string;
  relation: string;
  subjectType: string;
  subjectId: string;
};
export const checkSpicePermission = async (
  { tenantId, namespace, objectId, relation, subjectType, subjectId }: Check,
  env: SpiceEnvironment,
  signingSecret = env.DOCUMENSO_PROD_SIGNING_SECRET,
  minimumToken?: string,
) => {
  const unavailable = { status: 503 as const, body: { allowed: false, reason: 'PROVIDER_UNAVAILABLE' } };
  const secret = env.DOCUMENSO_SPICEDB_TOKEN;
  if (!secret || secret.trim().length < 32 || secret === signingSecret) {
    return unavailable;
  }
  try {
    const url = new URL(env.DOCUMENSO_SPICEDB_ORIGIN ?? '');
    if (
      url.pathname !== '/' ||
      url.search ||
      url.hash ||
      url.username ||
      url.password ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1'))
    ) {
      return unavailable;
    }
    const deadline = AbortSignal.timeout(5000);
    const send = () =>
      fetch(new URL('/v1/permissions/check', url), {
        method: 'POST',
        signal: AbortSignal.any([deadline, AbortSignal.timeout(1500)]),
        redirect: 'error',
        headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          consistency:
            relation === 'viewer' && minimumToken
              ? { atLeastAsFresh: { token: minimumToken } }
              : { fullyConsistent: true },
          resource: spiceObject(tenantId, namespace, objectId),
          permission: relation,
          subject: { object: spiceObject(tenantId, subjectType, subjectId) },
        }),
      });
    let response = await send();
    for (let retry = 0; retry < 3 && (response.status === 429 || response.status >= 500); retry++) {
      const delay = response.headers.get('retry-after');
      if (delay !== null && delay !== '0') {
        break;
      }
      await response.body?.cancel();
      await backoff(10 * 2 ** retry + Math.floor(Math.random() * 10), undefined, { signal: deadline });
      response = await send();
    }
    const result = await readDecision(response);
    return {
      status: 200 as const,
      body: {
        allowed: result.permissionship === 'PERMISSIONSHIP_HAS_PERMISSION',
        reason: result.permissionship,
        checkedAt: result.checkedAt.token,
      },
    };
  } catch {
    return unavailable;
  }
};
type Verdict = Awaited<ReturnType<typeof checkSpicePermission>>;

// A token identifies a consistency boundary, never a principal. Only reuse a
// positive viewer verdict at that exact revision after local authorization.
export const createSpiceReader = (now = Date.now) => {
  const entries = new Map<string, { expires: number; verdict?: Verdict }>();
  return async (
    check: Check,
    env: SpiceEnvironment,
    signingSecret: string,
    revision: string,
    token?: string,
  ): Promise<Verdict> => {
    if (check.relation !== 'viewer' || !env.DOCUMENSO_SPICEDB_TOKEN || env.DOCUMENSO_SPICEDB_TOKEN === signingSecret) {
      return checkSpicePermission(check, env, signingSecret);
    }
    if (token !== undefined && !validZedToken(token)) {
      return { status: 503, body: { allowed: false, reason: 'PROVIDER_UNAVAILABLE' } };
    }
    const key = computePayloadHash({
      check,
      revision,
      origin: env.DOCUMENSO_SPICEDB_ORIGIN,
      credential: env.DOCUMENSO_SPICEDB_TOKEN,
    });
    const previous = entries.get(key);
    const current = now();
    if (
      token &&
      previous &&
      previous.expires > current &&
      previous.verdict?.status === 200 &&
      previous.verdict.body.checkedAt === token
    ) {
      return { status: 200, body: { ...previous.verdict.body } };
    }
    entries.delete(key);
    if (entries.size >= 1024) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) {
        entries.delete(oldest);
      }
    }
    const pending: { expires: number; verdict?: Verdict } = { expires: current + 60000 };
    entries.set(key, pending);
    const fresh = await checkSpicePermission(check, env, signingSecret, token);
    // A later check supersedes this request, even if this response arrives last.
    if (entries.get(key) === pending) {
      if (fresh.status === 200 && fresh.body.allowed) {
        pending.verdict = { status: 200, body: { ...fresh.body } };
      } else {
        entries.delete(key);
      }
    }
    return fresh;
  };
};

// Always derive the subject and the resource from authenticated request
// context and the resolved database envelope. Never reuse a read verdict.
export const envelopeWriteDecision = async (
  envelope: { id: string; type: string; team: { organisationId: string } },
  userId: number,
  env: SpiceEnvironment = process.env,
) => {
  const tenantId = envelope.team.organisationId;
  if (!isFeatureEnabled(env, 'R33-F09', tenantId)) {
    return 'LOCAL';
  }
  if (!Number.isSafeInteger(userId) || userId < 1 || !['TEMPLATE', 'DOCUMENT'].includes(envelope.type)) {
    return 'DENIED';
  }
  const result = await checkSpicePermission(
    {
      tenantId,
      namespace: envelope.type === 'TEMPLATE' ? 'template' : 'envelope',
      objectId: envelope.id,
      relation: 'editor',
      subjectType: 'user',
      subjectId: String(userId),
    },
    env,
  );
  if (result.status !== 200) {
    return 'UNAVAILABLE';
  }
  return result.body.allowed ? 'ALLOWED' : 'DENIED';
};
