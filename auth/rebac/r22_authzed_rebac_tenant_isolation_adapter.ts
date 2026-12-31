import { setTimeout as backoff } from 'node:timers/promises';
import { z } from 'zod';
import { computePayloadHash } from '../../core/prod-batch-1/shared_primitives';
import { isFeatureEnabled } from '../../core/prod-foundation/feature-access';
import { type PermissionRequest, probeOwnerGateway, requestOwnerDecision } from './own19-grpc';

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
async function readDecision(response: Response, owner: boolean) {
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
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    const schema = owner ? answer.extend({ checkedAt: answer.shape.checkedAt.strict() }).strict() : answer;
    return schema.parse(JSON.parse(text));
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
type Circuit = { failures: number[]; retryAt: number; probing: boolean };
const circuits = new Map<string, Circuit>();
const windowMs = 30000;
const cooldownMs = 15000;
const maxCircuits = 4096;

async function recoverGateway(
  url: URL,
  circuit: Circuit,
  now: () => number,
  deadline: AbortSignal,
  transport: 'http' | 'grpc-json',
) {
  if (circuit.probing || now() < circuit.retryAt) {
    return false;
  }
  circuit.probing = true;
  try {
    const signal = AbortSignal.any([deadline, AbortSignal.timeout(1500)]);
    if (transport === 'grpc-json') {
      if (!(await probeOwnerGateway(url, signal))) {
        return false;
      }
    } else {
      const response = await fetch(new URL('/healthz', url), { signal, redirect: 'error', cache: 'no-store' });
      await response.body?.cancel();
      if (!response.ok) {
        return false;
      }
    }
    circuit.failures = [];
    circuit.retryAt = 0;
    return true;
  } catch {
    return false;
  } finally {
    circuit.probing = false;
    if (circuit.retryAt) {
      circuit.retryAt = now() + cooldownMs;
    }
  }
}

export const checkSpicePermission = async (
  { tenantId, namespace, objectId, relation, subjectType, subjectId }: Check,
  env: SpiceEnvironment,
  signingSecret = env.DOCUMENSO_PROD_SIGNING_SECRET,
  minimumToken?: string,
  now: () => number = Date.now,
) => {
  const unavailable = { status: 503 as const, body: { allowed: false, reason: 'PROVIDER_UNAVAILABLE' } };
  const secret = env.DOCUMENSO_SPICEDB_TOKEN;
  if (!secret || !/^[!-~]{32,512}$/.test(secret) || secret === signingSecret || secret === env.NEXTAUTH_SECRET) {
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
    const transport = env.DOCUMENSO_SPICEDB_TRANSPORT ?? 'http';
    if (transport !== 'http' && transport !== 'grpc-json') {
      return unavailable;
    }
    const deadline = AbortSignal.timeout(5000);
    const key = computePayloadHash({ tenantId, origin: url.origin, transport });
    const circuit = circuits.get(key);
    if (circuit?.retryAt && !(await recoverGateway(url, circuit, now, deadline, transport))) {
      return unavailable;
    }
    // Count failed logical calls, not individual retries or access denials.
    const failed = () => {
      const time = now();
      const current = circuits.get(key) ?? { failures: [], retryAt: 0, probing: false };
      if (current.retryAt) {
        return unavailable;
      }
      current.failures = current.failures.filter((at) => at > time - windowMs);
      current.failures.push(time);
      if (current.failures.length >= 5) {
        current.retryAt = time + cooldownMs;
      }
      circuits.delete(key);
      if (circuits.size >= maxCircuits) {
        const oldest = circuits.keys().next().value;
        if (oldest !== undefined) {
          circuits.delete(oldest);
        }
      }
      circuits.set(key, current);
      return unavailable;
    };
    const input: PermissionRequest = {
      consistency:
        relation === 'viewer' && minimumToken ? { atLeastAsFresh: { token: minimumToken } } : { fullyConsistent: true },
      resource: spiceObject(tenantId, namespace, objectId),
      permission: relation,
      subject: { object: spiceObject(tenantId, subjectType, subjectId) },
    };
    const send = () => {
      const signal = AbortSignal.any([deadline, AbortSignal.timeout(1500)]);
      if (transport === 'grpc-json') {
        return requestOwnerDecision(url, secret, input, signal);
      }
      return fetch(new URL('/v1/permissions/check', url), {
        method: 'POST',
        signal,
        redirect: 'error',
        headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      });
    };
    try {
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
      if (response.status === 429 || response.status >= 500) {
        await response.body?.cancel();
        return failed();
      }
      const result = await readDecision(response, transport === 'grpc-json').catch(() => null);
      if (!result) {
        return unavailable;
      }
      return {
        status: 200 as const,
        body: {
          allowed: result.permissionship === 'PERMISSIONSHIP_HAS_PERMISSION',
          reason: result.permissionship,
          checkedAt: result.checkedAt.token,
        },
      };
    } catch {
      return failed();
    }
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
      transport: env.DOCUMENSO_SPICEDB_TRANSPORT ?? 'http',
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
