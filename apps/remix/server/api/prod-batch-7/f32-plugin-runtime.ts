import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

import type { FeatureStateRepository } from '../../../../../core/prod-batch-1/prisma_repositories';
import {
  createF32PluginRuntimeService,
  f32CreateSchema,
  f32UpdateSchema,
} from '../../../../../core/prod-batch-7/f32_plugin_runtime';
import type { ProdAuthGuard, ProdRole } from '../../../../../core/prod-foundation/prod_auth_guard';

export const F32_DEDICATED_BASE_PATH = '/documenso/plugin-runtime';
export const F32_ROADMAP_ALIAS_PATH = '/documenso/sandboxed-plugin-marketplace-hook-runtime';

export const createF32PluginRuntimeRoute = (deps: {
  authGuard: ProdAuthGuard;
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
}): Hono => {
  const service = createF32PluginRuntimeService({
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
      const auth = await authenticateRequest(c, 'manager');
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

      const parsed = f32CreateSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          { error: 'VALIDATION_ERROR', issues: parsed.error.issues },
          400 as ContentfulStatusCode,
          auth.headers,
        );
      }

      const result = await service.createInstalledExtension(auth.principal, parsed.data, idempotencyKey);
      if (!result.ok) {
        return c.json(
          { error: result.code, message: result.message, latencyMs: result.latencyMs },
          result.status as ContentfulStatusCode,
          auth.headers,
        );
      }

      return c.json(
        {
          feature: 'R33-F32',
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
      const result = await service.listInstalledExtensions(auth.principal, limit);

      if (!result.ok) {
        return c.json(
          { error: result.code, message: result.message, latencyMs: result.latencyMs },
          result.status as ContentfulStatusCode,
          auth.headers,
        );
      }

      return c.json(
        {
          feature: 'R33-F32',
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

      const result = await service.getInstalledExtension(auth.principal, c.req.param('id'));
      if (!result.ok) {
        return c.json(
          { error: result.code, message: result.message, latencyMs: result.latencyMs },
          result.status as ContentfulStatusCode,
          auth.headers,
        );
      }

      return c.json(
        {
          feature: 'R33-F32',
          record: result.data.record,
          auditValid: result.data.auditValid,
          latencyMs: result.latencyMs,
        },
        200 as ContentfulStatusCode,
        auth.headers,
      );
    });

    sub.get('/:id/events', async (c) => {
      const auth = await authenticateRequest(c, 'viewer');
      if (!auth.ok) {
        return c.json({ error: auth.code, message: auth.message }, auth.status as ContentfulStatusCode, auth.headers);
      }

      const result = await service.formatSseForInstalledExtension(auth.principal, c.req.param('id'));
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

      const parsed = f32UpdateSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          { error: 'VALIDATION_ERROR', issues: parsed.error.issues },
          400 as ContentfulStatusCode,
          auth.headers,
        );
      }

      const result = await service.updateInstalledExtension(auth.principal, c.req.param('id'), parsed.data);
      if (!result.ok) {
        return c.json(
          { error: result.code, message: result.message, latencyMs: result.latencyMs },
          result.status as ContentfulStatusCode,
          auth.headers,
        );
      }

      return c.json(
        {
          feature: 'R33-F32',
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

      const result = await service.deleteInstalledExtension(auth.principal, c.req.param('id'));
      if (!result.ok) {
        return c.json(
          { error: result.code, message: result.message, latencyMs: result.latencyMs },
          result.status as ContentfulStatusCode,
          auth.headers,
        );
      }

      return c.json(
        {
          feature: 'R33-F32',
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
  app.route(F32_DEDICATED_BASE_PATH, sub);
  app.route(F32_ROADMAP_ALIAS_PATH, sub);

  return app;
};
