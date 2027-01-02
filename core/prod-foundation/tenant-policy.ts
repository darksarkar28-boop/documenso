import { Prisma, type PrismaClient } from '@prisma/client';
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
  db: Pick<PrismaClient, '$queryRaw' | '$executeRaw'>,
  capacity = 60,
  refillPerSecond = 30,
): TenantPolicy => {
  if (!Number.isSafeInteger(capacity) || capacity < 1 || !Number.isFinite(refillPerSecond) || refillPerSecond <= 0) {
    throw new RangeError('Invalid tenant quota');
  }

  // PostgreSQL serializes conflicting upserts. Anchor the refill to one
  // timestamp and never wind the clock back when requests arrive out of order.
  const available = Prisma.sql`LEAST(${capacity}::float8, bucket.tokens +
    GREATEST(0, EXTRACT(EPOCH FROM excluded.refilled_at - bucket.refilled_at)::float8) * ${refillPerSecond}::float8)`;
  const degraded = Prisma.sql`(SELECT count(*) FROM unnest(bucket.failures) AS f(ts)
    WHERE ts > statement_timestamp() - ${CIRCUIT_OPEN_WINDOW_MS} * interval '1 ms') >= ${CIRCUIT_FAILURE_THRESHOLD}`;
  return {
    admit: async (tenant) => {
      const [row] = await db.$queryRaw<{ tokens: number }[]>`
        INSERT INTO documenso_prod_tenant_limits AS bucket (tenant_id, tokens, refilled_at)
        VALUES (${tenant}, ${capacity - 1}, statement_timestamp())
        ON CONFLICT (tenant_id) DO UPDATE
        SET tokens = ${available} - 1,
            refilled_at = GREATEST(bucket.refilled_at, excluded.refilled_at)
        WHERE ${available} >= 1 AND NOT (${degraded})
        RETURNING tokens`;
      if (row) {
        return { status: 200, remaining: Math.floor(row.tokens) };
      }
      // Only denied callers need another round trip to distinguish the cause.
      // The admission decision is final even if the window closes in between.
      const [reason] = await db.$queryRaw<{ degraded: boolean }[]>`
        SELECT ${degraded} AS degraded FROM documenso_prod_tenant_limits AS bucket
          WHERE tenant_id=${tenant}`;
      return { status: !reason || reason.degraded ? 503 : 429, remaining: 0 };
    },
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
