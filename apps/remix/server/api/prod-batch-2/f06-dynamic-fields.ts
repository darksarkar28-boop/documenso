import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { FeatureStateRepository } from '../../../../../core/prod-batch-1/prisma_repositories';
import {
  createF06DynamicFieldsService,
  type DraftWriter,
  type F06PayloadState,
  f06CreateSchema,
  f06UpdateSchema,
} from '../../../../../core/prod-batch-2/f06_dynamic_fields';
import { graphqlPlans, QueryError, type QueryPolicy, queryPlans } from '../../../../../core/prod-batch-2/f06_query';
import type { ProdAuthGuard, ProdRole } from '../../../../../core/prod-foundation/prod_auth_guard';
import { progressStream } from '../../../../../core/prod-foundation/progress';

export const F06_DEDICATED_BASE_PATH = '/documenso/dynamic-fields';
export const F06_ROADMAP_ALIAS_PATH = '/documenso/dynamic-conditional-calculated-fields';

export const createF06DynamicFieldsRoute = (deps: {
  authGuard: ProdAuthGuard;
  policy?: QueryPolicy;
  apply?: DraftWriter;
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
}): Hono => {
  const service = createF06DynamicFieldsService({
    apply: deps.apply,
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

    for (const endpoint of ['/query', '/graphql']) {
      sub.get(endpoint, async (c) => {
        const auth = await authenticateRequest(c, 'viewer');
        if (!auth.ok) {
          return c.json({ error: auth.code }, auth.status as ContentfulStatusCode, auth.headers);
        }
        const context = { principal: auth.principal, secret: deps.getSigningSecret(), policy: deps.policy };
        c.header('Cache-Control', 'private, no-store');
        try {
          // A proxy and the application may disagree about which occurrence
          // wins. Decode once and reject ambiguous scopes before authorization.
          const params = new URL(c.req.url).searchParams;
          const input = Object.fromEntries(params);
          if (
            params.size !== Object.keys(input).length ||
            (endpoint === '/graphql' && (params.size !== 1 || !params.has('query')))
          ) {
            throw new QueryError(400);
          }
          const result =
            endpoint === '/query' ? await queryPlans(input, context) : await graphqlPlans(input.query, context);
          return c.json(result, 200, auth.headers);
        } catch (err) {
          return c.json({ error: 'QUERY_UNAVAILABLE' }, err instanceof QueryError ? err.status : 503, auth.headers);
        }
      });
    }
    sub.post('/', async (c) => {
      const auth = await authenticateRequest(c, 'member');
      if (!auth.ok) {
        return c.json({ error: auth.code, message: auth.message }, auth.status as ContentfulStatusCode, auth.headers);
      }

      const idempotencyKey = c.req.header('idempotency-key')?.trim();
      if (!idempotencyKey || idempotencyKey.length < 8) {
        return c.json(
          { error: 'MISSING_IDEMPOTENCY_KEY', message: 'Idempotency-Key header (min 8 chars) is required' },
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

      const parsed = f06CreateSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          { error: 'VALIDATION_ERROR', issues: parsed.error.issues },
          400 as ContentfulStatusCode,
          auth.headers,
        );
      }

      const result = await service.createPlan(auth.principal, parsed.data, idempotencyKey);
      if (!result.ok) {
        return c.json(
          { error: result.code, message: result.message, latencyMs: result.latencyMs },
          result.status as ContentfulStatusCode,
          auth.headers,
        );
      }

      return c.json(
        {
          feature: 'R33-F06',
          replayed: result.data.replayed,
          record: result.data.record,
          event: result.data.event,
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

      const rawLimit = Number(c.req.query('limit') ?? '50');
      const limit = Number.isFinite(rawLimit) ? rawLimit : 50;
      const result = await service.listPlans(auth.principal, limit);

      if (!result.ok) {
        return c.json(
          { error: result.code, message: result.message, latencyMs: result.latencyMs },
          result.status as ContentfulStatusCode,
          auth.headers,
        );
      }

      return c.json(
        {
          feature: 'R33-F06',
          items: result.data.items.map((row) => {
            const payload = row.payload_json as F06PayloadState;
            return {
              ...row,
              payload: { evaluatedFields: payload.evaluatedFields, appliedToDraft: payload.appliedToDraft },
            };
          }),
          latencyMs: result.latencyMs,
        },
        200 as ContentfulStatusCode,
        auth.headers,
      );
    });

    sub.get('/:id', async (c) => {
      const auth = await authenticateRequest(c, 'viewer');
      if (!auth.ok) {
        return c.json({ error: auth.code, message: auth.message }, auth.status as ContentfulStatusCode, auth.headers);
      }

      const result = await service.getPlan(auth.principal, c.req.param('id'));
      if (!result.ok) {
        return c.json(
          { error: result.code, message: result.message, latencyMs: result.latencyMs },
          result.status as ContentfulStatusCode,
          auth.headers,
        );
      }

      return c.json(
        {
          feature: 'R33-F06',
          record: result.data.record,
          auditValid: result.data.auditValid,
          latencyMs: result.latencyMs,
        },
        200 as ContentfulStatusCode,
        auth.headers,
      );
    });

    sub.get('/:id/events', progressStream(deps, 'R33-F06'), async (c) => {
      const auth = await authenticateRequest(c, 'viewer');
      if (!auth.ok) {
        return c.json({ error: auth.code, message: auth.message }, auth.status as ContentfulStatusCode, auth.headers);
      }

      const result = await service.formatSseForPlan(auth.principal, c.req.param('id'));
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
      const auth = await authenticateRequest(c, 'member');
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

      const parsed = f06UpdateSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          { error: 'VALIDATION_ERROR', issues: parsed.error.issues },
          400 as ContentfulStatusCode,
          auth.headers,
        );
      }

      const result = await service.updatePlan(auth.principal, c.req.param('id'), parsed.data);
      if (!result.ok) {
        return c.json(
          { error: result.code, message: result.message, latencyMs: result.latencyMs },
          result.status as ContentfulStatusCode,
          auth.headers,
        );
      }

      return c.json(
        {
          feature: 'R33-F06',
          record: result.data.record,
          event: result.data.event,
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

      const result = await service.deletePlan(auth.principal, c.req.param('id'));
      if (!result.ok) {
        return c.json(
          { error: result.code, message: result.message, latencyMs: result.latencyMs },
          result.status as ContentfulStatusCode,
          auth.headers,
        );
      }

      return c.json(
        {
          feature: 'R33-F06',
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
  app.route(F06_DEDICATED_BASE_PATH, sub);
  app.route(F06_ROADMAP_ALIAS_PATH, sub);

  return app;
};
