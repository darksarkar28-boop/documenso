import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { FeatureStateRepository } from '../../../../../core/prod-batch-1/prisma_repositories';
import { validGrantIdempotencyKey } from '../../../../../core/prod-batch-4/f16_contract';
import {
  checkSdkCredential,
  createF16SdkApiGrantsService,
  type DiscoveryGrant,
  type F16PayloadState,
  f16CreateSchema,
  f16UpdateSchema,
  publicGrant,
  publicGrantEvent,
} from '../../../../../core/prod-batch-4/f16_sdk_api_grants';
import type { ProdAuthGuard, ProdRole } from '../../../../../core/prod-foundation/prod_auth_guard';
import { progressStream } from '../../../../../core/prod-foundation/progress';

export const F16_DEDICATED_BASE_PATH = '/documenso/sdk-api-grants';
export const F16_ROADMAP_ALIAS_PATH = '/documenso/frozen-v1-0-openapi-grpc-typed-client-sdks';

export const createF16SdkApiGrantsRoute = (deps: {
  authGuard: ProdAuthGuard;
  repository: FeatureStateRepository;
  isEnabled?: (tenant: string) => boolean;
  discover?: (
    tenant: string,
    id: string,
    key: string,
  ) => Promise<(DiscoveryGrant & { remaining: number | null }) | null>;
  admitGrant?: (tenant: string, id: string, capacity: number) => Promise<number | null>;
  getSigningSecret: () => string;
}): Hono => {
  const service = createF16SdkApiGrantsService({
    repository: deps.repository,
    getSigningSecret: deps.getSigningSecret,
  });

  const buildSubApp = (): Hono => {
    const sub = new Hono();

    const authenticateRequest = async (
      c: { req: { header: (name: string) => string | undefined } },
      role: ProdRole,
    ) => {
      return await deps.authGuard.authenticate(
        {
          authorization: c.req.header('authorization'),
          apiKey: c.req.header('x-api-key'),
          cookie: c.req.header('cookie'),
          requestedTenantId: c.req.header('x-tenant-id'),
        },
        {
          requiredRole: role,
        },
      );
    };

    sub.post('/', async (c) => {
      const auth = await authenticateRequest(c, 'member');
      if (!auth.ok) {
        return c.json({ error: auth.code, message: auth.message }, auth.status as ContentfulStatusCode, auth.headers);
      }

      const idempotencyKey = c.req.header('idempotency-key');
      const missingKey = !idempotencyKey || idempotencyKey.length < 8;
      if (!validGrantIdempotencyKey(idempotencyKey)) {
        return c.json(
          {
            error: missingKey ? 'MISSING_IDEMPOTENCY_KEY' : 'INVALID_IDEMPOTENCY_KEY',
            message: 'Idempotency-Key must contain 8 to 256 visible ASCII characters',
          },
          400 as ContentfulStatusCode,
          auth.headers,
        );
      }

      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return c.json(
          { error: 'INVALID_JSON', message: 'Request body must be valid JSON' },
          400 as ContentfulStatusCode,
          auth.headers,
        );
      }

      const parsed = f16CreateSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          { error: 'VALIDATION_ERROR', issues: parsed.error.issues },
          400 as ContentfulStatusCode,
          auth.headers,
        );
      }

      const result = await service.createGrant(auth.principal, parsed.data, idempotencyKey);
      if (!result.ok) {
        return c.json(
          { error: result.code, message: result.message, latencyMs: result.latencyMs },
          result.status as ContentfulStatusCode,
          auth.headers,
        );
      }

      return c.json(
        {
          feature: 'R33-F16',
          replayed: result.data.replayed,
          record: publicGrant(result.data.record),
          issuedKey: result.data.issuedKey,
          event: publicGrantEvent(result.data.event),
          latencyMs: result.latencyMs,
        },
        result.status as ContentfulStatusCode,
        auth.headers,
      );
    });

    sub.get('/', async (c) => {
      const auth = await authenticateRequest(c, 'viewer');
      if (!auth.ok) {
        return c.json({ error: auth.code, message: auth.message }, auth.status as ContentfulStatusCode, auth.headers);
      }

      const rawLimit = c.req.query('limit') ?? '50';
      const limit = Number(rawLimit);
      if (!/^[1-9]\d*$/.test(rawLimit) || !Number.isSafeInteger(limit)) {
        return c.json({ error: 'INVALID_LIMIT' }, 400, auth.headers);
      }
      const result = await service.listGrants(auth.principal, limit);

      if (!result.ok) {
        return c.json(
          { error: result.code, message: result.message, latencyMs: result.latencyMs },
          result.status as ContentfulStatusCode,
          auth.headers,
        );
      }

      return c.json(
        {
          feature: 'R33-F16',
          items: result.data.items.map(publicGrant),
          latencyMs: result.latencyMs,
        },
        200 as ContentfulStatusCode,
        auth.headers,
      );
    });

    sub.get('/:id/contract', async (c) => {
      c.header('Cache-Control', 'no-store');
      const tenant = c.req.header('x-tenant-id');
      const key = c.req.header('authorization')?.match(/^Bearer (sdk_[a-zA-Z0-9_-]{43})$/)?.[1];
      if (!tenant || !key || !deps.isEnabled?.(tenant)) {
        return c.json({ error: 'INVALID_GRANT' }, 401);
      }
      const id = c.req.param('id');
      const record = await (deps.discover
        ? deps.discover(tenant, id, key)
        : deps.repository.findByIdForTenant(tenant, id)
      ).catch(() => undefined);
      if (record === undefined) {
        return c.json({ error: 'GRANT_LOOKUP_UNAVAILABLE' }, 503);
      }
      if (!record || !checkSdkCredential(record, key, 'contract:read')) {
        return c.json({ error: 'INVALID_GRANT' }, 401);
      }
      const { apiVersion, contractFingerprint, openApiSchemaSha256, rateLimitPerMin } =
        record.payload_json as F16PayloadState;
      if (!Number.isSafeInteger(rateLimitPerMin) || rateLimitPerMin < 10 || rateLimitPerMin > 10000) {
        return c.json({ error: 'GRANT_QUOTA_UNAVAILABLE' }, 503);
      }
      const remaining =
        'remaining' in record
          ? record.remaining
          : await deps.admitGrant?.(tenant, record.id, rateLimitPerMin).catch(() => undefined);
      if (remaining === undefined) {
        return c.json({ error: 'GRANT_QUOTA_UNAVAILABLE' }, 503);
      }
      c.header('RateLimit-Limit', String(rateLimitPerMin));
      c.header('RateLimit-Remaining', String(remaining ?? 0));
      if (remaining === null) {
        c.header('Retry-After', '60');
        return c.json({ error: 'GRANT_QUOTA_EXCEEDED' }, 429);
      }
      return c.json({ apiVersion, contractFingerprint, openApiSchemaSha256 });
    });

    sub.get('/:id', async (c) => {
      const auth = await authenticateRequest(c, 'viewer');
      if (!auth.ok) {
        return c.json({ error: auth.code, message: auth.message }, auth.status as ContentfulStatusCode, auth.headers);
      }

      const result = await service.getGrant(auth.principal, c.req.param('id'));
      if (!result.ok) {
        return c.json(
          { error: result.code, message: result.message, latencyMs: result.latencyMs },
          result.status as ContentfulStatusCode,
          auth.headers,
        );
      }

      return c.json(
        {
          feature: 'R33-F16',
          record: publicGrant(result.data.record),
          auditValid: result.data.auditValid,
          latencyMs: result.latencyMs,
        },
        200 as ContentfulStatusCode,
        auth.headers,
      );
    });

    sub.get('/:id/events', progressStream(deps, 'R33-F16'), async (c) => {
      const auth = await authenticateRequest(c, 'viewer');
      if (!auth.ok) {
        return c.json({ error: auth.code, message: auth.message }, auth.status as ContentfulStatusCode, auth.headers);
      }

      const result = await service.formatSseForGrant(auth.principal, c.req.param('id'));
      if (!result.ok) {
        return c.json(
          { error: result.code, message: result.message, latencyMs: result.latencyMs },
          result.status as ContentfulStatusCode,
          auth.headers,
        );
      }

      return c.body(result.data.sseFrame, 200 as ContentfulStatusCode, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
      });
    });

    sub.patch('/:id', async (c) => {
      const auth = await authenticateRequest(c, 'manager');
      if (!auth.ok) {
        return c.json({ error: auth.code, message: auth.message }, auth.status as ContentfulStatusCode, auth.headers);
      }

      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return c.json(
          { error: 'INVALID_JSON', message: 'Request body must be valid JSON' },
          400 as ContentfulStatusCode,
          auth.headers,
        );
      }

      const parsed = f16UpdateSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          { error: 'VALIDATION_ERROR', issues: parsed.error.issues },
          400 as ContentfulStatusCode,
          auth.headers,
        );
      }

      // Older Studio callers send only the body version. A supplied HTTP
      // precondition must agree with it before the service can rotate a key.
      const ifMatch = c.req.header('if-match');
      if (ifMatch !== undefined) {
        const version = /^"([1-9]\d*)"$/.exec(ifMatch)?.[1];
        if (!version || !Number.isSafeInteger(Number(version))) {
          return c.json({ error: 'INVALID_VERSION' }, 400, auth.headers);
        }
        if (Number(version) !== parsed.data.expectedVersion) {
          return c.json({ error: 'VERSION_CONFLICT' }, 409, auth.headers);
        }
      }

      const result = await service.updateGrant(auth.principal, c.req.param('id'), parsed.data);
      if (!result.ok) {
        return c.json(
          { error: result.code, message: result.message, latencyMs: result.latencyMs },
          result.status as ContentfulStatusCode,
          auth.headers,
        );
      }

      return c.json(
        {
          feature: 'R33-F16',
          record: publicGrant(result.data.record),
          issuedKey: result.data.issuedKey,
          event: publicGrantEvent(result.data.event),
          latencyMs: result.latencyMs,
        },
        200 as ContentfulStatusCode,
        auth.headers,
      );
    });

    sub.delete('/:id', async (c) => {
      const auth = await authenticateRequest(c, 'manager');
      if (!auth.ok) {
        return c.json({ error: auth.code, message: auth.message }, auth.status as ContentfulStatusCode, auth.headers);
      }

      const result = await service.deleteGrant(auth.principal, c.req.param('id'));
      if (!result.ok) {
        return c.json(
          { error: result.code, message: result.message, latencyMs: result.latencyMs },
          result.status as ContentfulStatusCode,
          auth.headers,
        );
      }

      return c.json(
        {
          feature: 'R33-F16',
          deleted: result.data.deleted,
          ledgerPreserved: result.data.ledgerPreserved,
          latencyMs: result.latencyMs,
        },
        200 as ContentfulStatusCode,
        auth.headers,
      );
    });

    return sub;
  };

  const app = new Hono();
  const sub = buildSubApp();
  app.route(F16_DEDICATED_BASE_PATH, sub);
  app.route(F16_ROADMAP_ALIAS_PATH, sub);

  return app;
};
