import { randomUUID } from 'node:crypto';
import { type Context, Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { createF03AutoFieldsService } from '../../../../../core/prod-batch-1/f03_auto_fields';
import type { PlacementProvider } from '../../../../../core/prod-batch-1/f03_r38';
import type { FeatureStateRepository } from '../../../../../core/prod-batch-1/prisma_repositories';
import type { ProdAuthGuard, ProdAuthHeaders, ProdRole } from '../../../../../core/prod-foundation/prod_auth_guard';
import { progressStream } from '../../../../../core/prod-foundation/progress';

const extractAuthHeaders = (c: Context): ProdAuthHeaders => {
  return {
    authorization: c.req.header('authorization'),
    apiKey: c.req.header('x-api-key'),
    cookie: c.req.header('cookie'),
    requestedTenantId: c.req.header('x-tenant-id'),
  };
};

const parseJsonBody = async (c: Context): Promise<{ ok: true; data: unknown } | { ok: false }> => {
  try {
    const data: unknown = await c.req.json();
    return { ok: true, data };
  } catch {
    return { ok: false };
  }
};

export const createF03AutoFieldsRoute = (deps: {
  authGuard: ProdAuthGuard;
  provider?: PlacementProvider;
  repository: FeatureStateRepository;
}) => {
  const service = createF03AutoFieldsService({
    repository: deps.repository,
    provider: deps.provider,
  });

  const authenticateRequest = async (c: Context, requiredRole: ProdRole) => {
    return await deps.authGuard.authenticate(extractAuthHeaders(c), {
      requiredRole,
    });
  };

  const featureRouter = new Hono();

  featureRouter.post('/', async (c) => {
    const auth = await authenticateRequest(c, 'member');
    if (!auth.ok) {
      return c.json(
        {
          code: auth.code,
          message: auth.message,
        },
        auth.status as ContentfulStatusCode,
        auth.headers,
      );
    }

    const body = await parseJsonBody(c);
    if (!body.ok) {
      return c.json(
        {
          code: 'INVALID_JSON',
          message: 'Request body must be valid JSON',
        },
        400 as ContentfulStatusCode,
        auth.headers,
      );
    }

    const idempotencyKey =
      c.req.header('idempotency-key')?.trim() || c.req.header('x-idempotency-key')?.trim() || randomUUID();

    const result = await service.createPlacement(auth.principal, body.data, idempotencyKey);
    if (!result.ok) {
      return c.json(
        {
          code: result.code,
          message: result.message,
          ...(result.details !== undefined ? { details: result.details } : {}),
          ...(result.existingId !== undefined ? { existingId: result.existingId } : {}),
          latencyMs: result.latencyMs,
        },
        result.status as ContentfulStatusCode,
        auth.headers,
      );
    }

    return c.json(
      {
        outcome: result.outcome,
        record: result.record,
        cloudEvent: result.cloudEvent,
        sseFrame: result.sseFrame,
        latencyMs: result.latencyMs,
      },
      result.status as ContentfulStatusCode,
      auth.headers,
    );
  });

  featureRouter.get('/', async (c) => {
    const auth = await authenticateRequest(c, 'viewer');
    if (!auth.ok) {
      return c.json(
        {
          code: auth.code,
          message: auth.message,
        },
        auth.status as ContentfulStatusCode,
        auth.headers,
      );
    }

    const rawLimit = c.req.query('limit');
    const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : 50;
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 50;

    const result = await service.listPlacements(auth.principal, limit);
    return c.json(
      {
        items: result.items,
        count: result.count,
        latencyMs: result.latencyMs,
      },
      result.status as ContentfulStatusCode,
      auth.headers,
    );
  });

  featureRouter.get('/:id', async (c) => {
    const auth = await authenticateRequest(c, 'viewer');
    if (!auth.ok) {
      return c.json(
        {
          code: auth.code,
          message: auth.message,
        },
        auth.status as ContentfulStatusCode,
        auth.headers,
      );
    }

    const id = c.req.param('id');
    const result = await service.getPlacement(auth.principal, id);
    if (!result.ok) {
      return c.json(
        {
          code: result.code,
          message: result.message,
          latencyMs: result.latencyMs,
        },
        result.status as ContentfulStatusCode,
        auth.headers,
      );
    }

    return c.json(
      {
        record: result.record,
        cloudEvent: result.cloudEvent,
        latencyMs: result.latencyMs,
      },
      result.status as ContentfulStatusCode,
      auth.headers,
    );
  });

  featureRouter.patch('/:id', async (c) => {
    const auth = await authenticateRequest(c, 'member');
    if (!auth.ok) {
      return c.json(
        {
          code: auth.code,
          message: auth.message,
        },
        auth.status as ContentfulStatusCode,
        auth.headers,
      );
    }

    const body = await parseJsonBody(c);
    if (!body.ok) {
      return c.json(
        {
          code: 'INVALID_JSON',
          message: 'Request body must be valid JSON',
        },
        400 as ContentfulStatusCode,
        auth.headers,
      );
    }

    const id = c.req.param('id');
    const result = await service.reconcileUpdate(auth.principal, id, body.data);
    if (!result.ok) {
      return c.json(
        {
          code: result.code,
          message: result.message,
          ...(result.details !== undefined ? { details: result.details } : {}),
          latencyMs: result.latencyMs,
        },
        result.status as ContentfulStatusCode,
        auth.headers,
      );
    }

    return c.json(
      {
        record: result.record,
        reconciliation: result.reconciliation,
        cloudEvent: result.cloudEvent,
        sseFrame: result.sseFrame,
        latencyMs: result.latencyMs,
      },
      result.status as ContentfulStatusCode,
      auth.headers,
    );
  });

  featureRouter.delete('/:id', async (c) => {
    const auth = await authenticateRequest(c, 'member');
    if (!auth.ok) {
      return c.json(
        {
          code: auth.code,
          message: auth.message,
        },
        auth.status as ContentfulStatusCode,
        auth.headers,
      );
    }

    const id = c.req.param('id');
    const result = await service.deletePlacement(auth.principal, id);
    if (!result.ok) {
      return c.json(
        {
          code: result.code,
          message: result.message,
          latencyMs: result.latencyMs,
        },
        result.status as ContentfulStatusCode,
        auth.headers,
      );
    }

    return c.json(
      {
        deleted: result.deleted,
        id: result.id,
        cloudEvent: result.cloudEvent,
        sseFrame: result.sseFrame,
        latencyMs: result.latencyMs,
      },
      result.status as ContentfulStatusCode,
      auth.headers,
    );
  });

  featureRouter.get('/:id/events', progressStream(deps, 'R33-F03'), async (c) => {
    const auth = await authenticateRequest(c, 'viewer');
    if (!auth.ok) {
      return c.json(
        {
          code: auth.code,
          message: auth.message,
        },
        auth.status as ContentfulStatusCode,
        auth.headers,
      );
    }

    const id = c.req.param('id');
    const result = await service.getPlacement(auth.principal, id);
    if (!result.ok) {
      return c.json(
        {
          code: result.code,
          message: result.message,
          latencyMs: result.latencyMs,
        },
        result.status as ContentfulStatusCode,
        auth.headers,
      );
    }

    return new Response(result.sseFrame, {
      status: 200,
      headers: {
        'Cache-Control': 'no-cache, no-store',
        Connection: 'keep-alive',
        'Content-Type': 'text/event-stream; charset=utf-8',
      },
    });
  });

  const app = new Hono();
  app.route('/documenso/auto-fields', featureRouter);
  app.route('/documenso/r34-ocr-r38-ai-auto-field-placement', featureRouter);

  return app;
};
