import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { FeatureStateRepository } from '../../../../../core/prod-batch-1/prisma_repositories';
import {
  createF09RebacIsolationService,
  F09_FEATURE_CODE,
  f09CreateSchema,
  f09UpdateSchema,
} from '../../../../../core/prod-batch-2/f09_rebac_isolation';
import { checkPermission, createSpiceReader, validZedToken } from '../../../../../core/prod-batch-2/f09_spicedb';
import type { ProdAuthGuard, ProdRole } from '../../../../../core/prod-foundation/prod_auth_guard';
import { progressStream } from '../../../../../core/prod-foundation/progress';

export const F09_DEDICATED_BASE_PATH = '/documenso/rebac-isolation';
export const F09_ROADMAP_ALIAS_PATH = '/documenso/r22-authzed-rebac-tenant-isolation';

export const createF09RebacIsolationRoute = (deps: {
  authGuard: ProdAuthGuard;
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  spiceEnv?: Record<string, string | undefined>;
}): Hono => {
  const read = createSpiceReader();
  const service = createF09RebacIsolationService({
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

      const parsed = f09CreateSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          { error: 'VALIDATION_ERROR', issues: parsed.error.issues },
          400 as ContentfulStatusCode,
          auth.headers,
        );
      }

      const result = await service.createPolicy(auth.principal, parsed.data, idempotencyKey);
      if (!result.ok) {
        return c.json(
          { error: result.code, message: result.message, latencyMs: result.latencyMs },
          result.status as ContentfulStatusCode,
          auth.headers,
        );
      }

      return c.json(
        {
          feature: F09_FEATURE_CODE,
          replayed: result.data.replayed,
          decision: result.data.decision,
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
      const result = await service.listPolicies(auth.principal, limit);

      if (!result.ok) {
        return c.json(
          { error: result.code, message: result.message, latencyMs: result.latencyMs },
          result.status as ContentfulStatusCode,
          auth.headers,
        );
      }

      return c.json(
        {
          feature: F09_FEATURE_CODE,
          items: result.data.items,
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

      const result = await service.getPolicy(auth.principal, c.req.param('id'));
      if (!result.ok) {
        return c.json(
          { error: result.code, message: result.message, latencyMs: result.latencyMs },
          result.status as ContentfulStatusCode,
          auth.headers,
        );
      }

      return c.json(
        {
          feature: F09_FEATURE_CODE,
          record: result.data.record,
          auditValid: result.data.auditValid,
          latencyMs: result.latencyMs,
        },
        200 as ContentfulStatusCode,
        auth.headers,
      );
    });

    sub.get('/:id/check', async (c) => {
      c.header('Cache-Control', 'private, no-store');
      const auth = await authenticateRequest(c, 'admin');
      if (!auth.ok) {
        return c.json({ allowed: false, reason: auth.code }, auth.status, auth.headers);
      }
      const { tenantId } = auth.principal;
      const row = await deps.repository.findByIdForTenant(tenantId, c.req.param('id'));
      if (!row) {
        return c.json({ allowed: false, reason: 'NOT_FOUND' }, 404);
      }
      const minimum = c.req.header('x-documenso-zed-token');
      if (minimum !== undefined && !validZedToken(minimum)) {
        return c.json({ allowed: false, reason: 'INVALID_ZED_TOKEN' }, 400);
      }
      const result = await checkPermission(
        row,
        auth.principal,
        deps.getSigningSecret(),
        deps.spiceEnv ?? {},
        read,
        minimum,
      );
      if (result.body.allowed) {
        const latest = await deps.repository.findByIdForTenant(tenantId, row.id);
        if (
          !latest ||
          latest.version !== row.version ||
          latest.status !== 'ACTIVE' ||
          latest.audit_checksum !== row.audit_checksum ||
          latest.deleted_at !== null
        ) {
          return c.json({ allowed: false, reason: 'STALE' }, 409);
        }
      }
      return c.json(result.body, result.status);
    });

    sub.get('/:id/events', progressStream(deps, 'R33-F09'), async (c) => {
      const auth = await authenticateRequest(c, 'viewer');
      if (!auth.ok) {
        return c.json({ error: auth.code, message: auth.message }, auth.status as ContentfulStatusCode, auth.headers);
      }

      const result = await service.formatSseForPolicy(auth.principal, c.req.param('id'));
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

      const parsed = f09UpdateSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          { error: 'VALIDATION_ERROR', issues: parsed.error.issues },
          400 as ContentfulStatusCode,
          auth.headers,
        );
      }

      const result = await service.updatePolicy(auth.principal, c.req.param('id'), parsed.data);
      if (!result.ok) {
        return c.json(
          { error: result.code, message: result.message, latencyMs: result.latencyMs },
          result.status as ContentfulStatusCode,
          auth.headers,
        );
      }

      return c.json(
        {
          feature: F09_FEATURE_CODE,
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

      const result = await service.deletePolicy(auth.principal, c.req.param('id'));
      if (!result.ok) {
        return c.json(
          { error: result.code, message: result.message, latencyMs: result.latencyMs },
          result.status as ContentfulStatusCode,
          auth.headers,
        );
      }

      return c.json(
        {
          feature: F09_FEATURE_CODE,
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
  app.route(F09_DEDICATED_BASE_PATH, sub);
  app.route(F09_ROADMAP_ALIAS_PATH, sub);

  return app;
};
