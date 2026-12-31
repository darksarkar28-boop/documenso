import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { FeatureStateRepository } from '../../../../../core/prod-batch-1/prisma_repositories';
import { createObserver } from '../../../../../core/prod-batch-3/f11_observer';
import {
  createF11TelemetrySloService,
  F11_FEATURE_CODE,
  type F11PayloadState,
  f11CreateSchema,
  f11UpdateSchema,
  windowMetrics,
} from '../../../../../core/prod-batch-3/f11_telemetry_slo';
import type { ProdAuthGuard, ProdRole } from '../../../../../core/prod-foundation/prod_auth_guard';
import { progressStream } from '../../../../../core/prod-foundation/progress';

export const F11_DEDICATED_BASE_PATH = '/documenso/telemetry-slo';
export const F11_ROADMAP_ALIAS_PATH = '/documenso/r07-telemetry-error-usage-metering-hook';

export const createF11TelemetrySloRoute = (deps: {
  authGuard: ProdAuthGuard;
  telemetryEnv?: Record<string, string | undefined>;
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
}): Hono => {
  const service = createF11TelemetrySloService({
    repository: deps.repository,
    getSigningSecret: deps.getSigningSecret,
  });

  const observer = createObserver(deps.telemetryEnv ?? {}, deps.getSigningSecret);
  const buildSubApp = (): Hono => {
    const sub = new Hono();
    const breaches = new WeakMap<object, 'slo-breach' | 'usage-anomaly'>();
    const authenticated = new WeakMap<object, string>();
    sub.use('*', async (c, next) => {
      const start = performance.now();
      await next();
      const tenant = authenticated.get(c);
      if (tenant && !c.req.path.endsWith('/service-health')) {
        observer.observe(tenant, c.req.method, c.res.status, performance.now() - start, breaches.get(c));
      }
    });

    const authenticateRequest = async (
      c: { req: { header: (name: string) => string | undefined } },
      role: ProdRole,
    ) => {
      const result = await deps.authGuard.authenticate(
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
      if (result.ok) {
        authenticated.set(c, result.principal.tenantId);
      }
      return result;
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

      const parsed = f11CreateSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          { error: 'VALIDATION_ERROR', issues: parsed.error.issues },
          400 as ContentfulStatusCode,
          auth.headers,
        );
      }

      const result = await service.createWindow(auth.principal, parsed.data, idempotencyKey);
      if (!result.ok) {
        return c.json(
          { error: result.code, message: result.message, latencyMs: result.latencyMs },
          result.status as ContentfulStatusCode,
          auth.headers,
        );
      }

      if (!result.data.replayed) {
        const evaluation = (result.data.record.payload_json as F11PayloadState).evaluation;
        if (evaluation.costAnomalyCount > 0) {
          breaches.set(c, 'usage-anomaly');
        } else if (evaluation.sloBreached) {
          breaches.set(c, 'slo-breach');
        }
      }
      return c.json(
        {
          feature: F11_FEATURE_CODE,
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
      const result = await service.listWindows(auth.principal, limit);

      if (!result.ok) {
        return c.json(
          { error: result.code, message: result.message, latencyMs: result.latencyMs },
          result.status as ContentfulStatusCode,
          auth.headers,
        );
      }

      return c.json(
        {
          feature: F11_FEATURE_CODE,
          items: result.data.items,
          latencyMs: result.latencyMs,
        },
        200 as ContentfulStatusCode,
        auth.headers,
      );
    });

    sub.get('/service-health', async (c) => {
      const auth = await authenticateRequest(c, 'admin');
      if (!auth.ok) {
        return c.json({ error: auth.code }, auth.status, auth.headers);
      }
      return c.json(observer.snapshot(auth.principal.tenantId), 200, { 'Cache-Control': 'private, no-store' });
    });

    sub.get('/metrics', async (c) => {
      const auth = await authenticateRequest(c, 'admin');
      if (!auth.ok) {
        return c.json({ error: auth.code }, auth.status, auth.headers);
      }
      const rows = await deps.repository.listByTenant(auth.principal.tenantId, 100);
      return c.body(windowMetrics(rows.map((row) => row.payload_json as F11PayloadState)), 200, {
        'Cache-Control': 'no-store',
        'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
      });
    });

    sub.get('/:id', async (c) => {
      const auth = await authenticateRequest(c, 'viewer');
      if (!auth.ok) {
        return c.json({ error: auth.code, message: auth.message }, auth.status as ContentfulStatusCode, auth.headers);
      }

      const result = await service.getWindow(auth.principal, c.req.param('id'));
      if (!result.ok) {
        return c.json(
          { error: result.code, message: result.message, latencyMs: result.latencyMs },
          result.status as ContentfulStatusCode,
          auth.headers,
        );
      }

      return c.json(
        {
          feature: F11_FEATURE_CODE,
          record: result.data.record,
          auditValid: result.data.auditValid,
          latencyMs: result.latencyMs,
        },
        200 as ContentfulStatusCode,
        auth.headers,
      );
    });

    sub.get('/:id/events', progressStream(deps, 'R33-F11'), async (c) => {
      const auth = await authenticateRequest(c, 'viewer');
      if (!auth.ok) {
        return c.json({ error: auth.code, message: auth.message }, auth.status as ContentfulStatusCode, auth.headers);
      }

      const result = await service.formatSseForWindow(auth.principal, c.req.param('id'));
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

      const parsed = f11UpdateSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          { error: 'VALIDATION_ERROR', issues: parsed.error.issues },
          400 as ContentfulStatusCode,
          auth.headers,
        );
      }

      const result = await service.updateWindow(auth.principal, c.req.param('id'), parsed.data);
      if (!result.ok) {
        return c.json(
          { error: result.code, message: result.message, latencyMs: result.latencyMs },
          result.status as ContentfulStatusCode,
          auth.headers,
        );
      }

      return c.json(
        {
          feature: F11_FEATURE_CODE,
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

      const result = await service.deleteWindow(auth.principal, c.req.param('id'));
      if (!result.ok) {
        return c.json(
          { error: result.code, message: result.message, latencyMs: result.latencyMs },
          result.status as ContentfulStatusCode,
          auth.headers,
        );
      }

      return c.json(
        {
          feature: F11_FEATURE_CODE,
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
  app.route(F11_DEDICATED_BASE_PATH, sub);
  app.route(F11_ROADMAP_ALIAS_PATH, sub);

  return app;
};
