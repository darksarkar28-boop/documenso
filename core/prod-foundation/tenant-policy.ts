import type { PrismaClient } from '@prisma/client';
import type { MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';

import { CIRCUIT_FAILURE_THRESHOLD, CIRCUIT_OPEN_WINDOW_MS } from '../prod-batch-1/shared_primitives';
import { mutations } from './mutation-context';
import type { ProdAuthGuard } from './prod_auth_guard';

// These endpoints carry control data. Binary documents use the separate files API.
const limitMutationBody = bodyLimit({
  maxSize: 1024 * 1024,
  onError: (c) => c.json({ error: 'PAYLOAD_TOO_LARGE', message: 'Limit the request body to 1 MiB.' }, 413),
});

export type TenantPolicy = {
  admit: (tenant: string) => Promise<{ status: 200 | 429 | 503; remaining: number }>;
  recordFailure: (tenant: string) => Promise<void>;
};

export const postgresTenantPolicy = (
  db: Pick<PrismaClient, '$transaction' | '$executeRaw'>,
  capacity = 60,
  refillPerSecond = 30,
): TenantPolicy => {
  if (!Number.isSafeInteger(capacity) || capacity < 1 || !Number.isFinite(refillPerSecond) || refillPerSecond <= 0) {
    throw new RangeError('Invalid tenant quota');
  }

  return {
    admit: async (tenant) =>
      db.$transaction(async (tx) => {
        // Row locks serialize refill and debit across pods. Use the database clock to avoid host skew.
        await tx.$executeRaw`INSERT INTO documenso_prod_tenant_limits (tenant_id,tokens,refilled_at)
        VALUES (${tenant}, ${capacity}, clock_timestamp()) ON CONFLICT (tenant_id) DO NOTHING`;
        const [row] = await tx.$queryRaw<{ tokens: number; elapsed: number; degraded: boolean }[]>`
        SELECT tokens, EXTRACT(EPOCH FROM clock_timestamp() - refilled_at)::float8 AS elapsed,
          (SELECT count(*) FROM unnest(failures) AS f(ts)
           WHERE ts > clock_timestamp() - ${CIRCUIT_OPEN_WINDOW_MS} * interval '1 ms') >= ${CIRCUIT_FAILURE_THRESHOLD} AS degraded
        FROM documenso_prod_tenant_limits WHERE tenant_id = ${tenant} FOR UPDATE`;
        if (row.degraded) {
          return { status: 503 as const, remaining: 0 };
        }
        const available = Math.min(capacity, row.tokens + Math.max(0, row.elapsed) * refillPerSecond);
        if (available < 1) {
          return { status: 429 as const, remaining: 0 };
        }
        await tx.$executeRaw`UPDATE documenso_prod_tenant_limits SET tokens = ${available - 1},
        refilled_at = clock_timestamp() WHERE tenant_id = ${tenant}`;
        return { status: 200 as const, remaining: Math.floor(available - 1) };
      }),
    recordFailure: async (tenant) => {
      await db.$executeRaw`UPDATE documenso_prod_tenant_limits
        SET failures = array_prepend(clock_timestamp()::timestamptz, failures[1:${CIRCUIT_FAILURE_THRESHOLD - 1}])
        WHERE tenant_id = ${tenant}`;
    },
  };
};

export const protectProductionMutations =
  (guard: ProdAuthGuard, policy: TenantPolicy): MiddlewareHandler =>
  async (c, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
      return next();
    }
    c.header('Cache-Control', 'no-store');
    const deleting = c.req.method === 'DELETE';
    const auth = await guard.authenticate(
      {
        authorization: c.req.header('authorization'),
        apiKey: c.req.header('x-api-key'),
        cookie: c.req.header('cookie'),
        requestedTenantId: c.req.header('x-tenant-id'),
      },
      { requiredRole: deleting ? 'manager' : 'member' },
    );
    if (!auth.ok) {
      return c.json({ error: auth.code, message: auth.message }, auth.status);
    }
    const { tenantId, actorId } = auth.principal;
    const version = c.req.header('if-match')?.match(/^"([1-9]\d*)"$/)?.[1];
    if (deleting && (!version || !Number.isSafeInteger(Number(version)))) {
      return c.json({ error: 'VERSION_REQUIRED', message: 'Supply the quoted record version in If-Match.' }, 428);
    }
    const admission = await policy.admit(tenantId);
    if (admission.status !== 200) {
      c.header('Retry-After', admission.status === 503 ? '30' : '1');
      return c.json({ error: admission.status === 503 ? 'CIRCUIT_OPEN' : 'RATE_LIMITED' }, admission.status);
    }
    // The Node adapter can supply a lazy request without native Request internals.
    // bodyLimit reconstructs streamed requests, including DELETE without Content-Length.
    const { body, headers, method, signal, url } = c.req.raw;
    if (body && (!headers.has('content-length') || headers.has('transfer-encoding'))) {
      const init = { body, headers, method, signal, duplex: 'half' };
      c.req.raw = new Request(url, init);
    }
    return limitMutationBody(c, () =>
      mutations.run(
        { tenantId, actorId, expectedVersion: version ? Number(version) : undefined, remaining: admission.remaining },
        async () => {
          try {
            await next();
          } finally {
            if (c.error || c.res.status >= 500 || mutations.getStore()?.failed) {
              await policy.recordFailure(tenantId);
            }
          }
          if (mutations.getStore()?.conflict) {
            c.res = c.json({ error: 'VERSION_CONFLICT', message: 'Refresh the record before retrying.' }, 409);
          }
        },
      ),
    );
  };
