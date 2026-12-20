import { type Context, Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { createF04EmbeddedSdkService } from '../../../../../core/prod-batch-1/f04_embedded_sdk';
import type { FeatureStateRepository } from '../../../../../core/prod-batch-1/prisma_repositories';
import type { ProdAuthGuard, ProdRole } from '../../../../../core/prod-foundation/prod_auth_guard';

const DEDICATED_PATH = '/documenso/embedded-sdk';
const ROADMAP_SLUG_PATH = '/documenso/embedded-white-label-signing-sdk';

const authenticateRequest = async (c: Context, authGuard: ProdAuthGuard, requiredRole: ProdRole) => {
  return await authGuard.authenticate(
    {
      authorization: c.req.header('authorization'),
      apiKey: c.req.header('x-api-key'),
      cookie: c.req.header('cookie'),
      requestedTenantId: c.req.header('x-tenant-id'),
    },
    {
      requiredRole,
    },
  );
};

const applyNoStoreHeaders = (c: Context): void => {
  c.header('Cache-Control', 'no-store');
};

export const createF04EmbeddedSdkRoute = (deps: {
  authGuard: ProdAuthGuard;
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
}): Hono => {
  const service = createF04EmbeddedSdkService({
    repository: deps.repository,
    getSigningSecret: deps.getSigningSecret,
  });

  const featureRouter = new Hono();

  featureRouter.post('/', async (c) => {
    const auth = await authenticateRequest(c, deps.authGuard, 'member');
    applyNoStoreHeaders(c);
    if (!auth.ok) {
      return c.json(
        {
          ok: false,
          code: auth.code,
          message: auth.message,
        },
        auth.status as ContentfulStatusCode,
      );
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        {
          ok: false,
          code: 'INVALID_JSON',
          message: 'Request body must be valid JSON',
        },
        400 as ContentfulStatusCode,
      );
    }

    const idempotencyKey = c.req.header('idempotency-key') ?? c.req.header('x-idempotency-key') ?? '';
    const result = await service.createSession(auth.principal, body, idempotencyKey);

    if (result.ok) {
      c.header('Content-Security-Policy', result.cspFrameAncestors);
    }

    return c.json(result, result.status as ContentfulStatusCode);
  });

  featureRouter.get('/', async (c) => {
    const auth = await authenticateRequest(c, deps.authGuard, 'viewer');
    applyNoStoreHeaders(c);
    if (!auth.ok) {
      return c.json(
        {
          ok: false,
          code: auth.code,
          message: auth.message,
        },
        auth.status as ContentfulStatusCode,
      );
    }

    const rawLimit = c.req.query('limit');
    const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : 50;
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 50;
    const result = await service.listSessions(auth.principal, limit);

    return c.json(result, result.status as ContentfulStatusCode);
  });

  featureRouter.get('/:id', async (c) => {
    const auth = await authenticateRequest(c, deps.authGuard, 'viewer');
    applyNoStoreHeaders(c);
    if (!auth.ok) {
      return c.json(
        {
          ok: false,
          code: auth.code,
          message: auth.message,
        },
        auth.status as ContentfulStatusCode,
      );
    }

    const id = c.req.param('id');
    const result = await service.getSession(auth.principal, id);

    return c.json(result, result.status as ContentfulStatusCode);
  });

  featureRouter.patch('/:id', async (c) => {
    const auth = await authenticateRequest(c, deps.authGuard, 'member');
    applyNoStoreHeaders(c);
    if (!auth.ok) {
      return c.json(
        {
          ok: false,
          code: auth.code,
          message: auth.message,
        },
        auth.status as ContentfulStatusCode,
      );
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        {
          ok: false,
          code: 'INVALID_JSON',
          message: 'Request body must be valid JSON',
        },
        400 as ContentfulStatusCode,
      );
    }

    const id = c.req.param('id');
    const result = await service.updateSession(auth.principal, id, body);

    if (result.ok) {
      c.header('Content-Security-Policy', result.cspFrameAncestors);
    }

    return c.json(result, result.status as ContentfulStatusCode);
  });

  featureRouter.delete('/:id', async (c) => {
    const auth = await authenticateRequest(c, deps.authGuard, 'manager');
    applyNoStoreHeaders(c);
    if (!auth.ok) {
      return c.json(
        {
          ok: false,
          code: auth.code,
          message: auth.message,
        },
        auth.status as ContentfulStatusCode,
      );
    }

    const id = c.req.param('id');
    const result = await service.deleteSession(auth.principal, id);

    return c.json(result, result.status as ContentfulStatusCode);
  });

  featureRouter.get('/:id/events', async (c) => {
    const auth = await authenticateRequest(c, deps.authGuard, 'viewer');
    if (!auth.ok) {
      applyNoStoreHeaders(c);
      return c.json(
        {
          ok: false,
          code: auth.code,
          message: auth.message,
        },
        auth.status as ContentfulStatusCode,
      );
    }

    const id = c.req.param('id');
    const result = await service.getSession(auth.principal, id);
    if (!result.ok) {
      applyNoStoreHeaders(c);
      return c.json(result, result.status as ContentfulStatusCode);
    }

    return new Response(result.sseFrame, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store',
        Connection: 'keep-alive',
      },
    });
  });

  const app = new Hono();
  app.route(DEDICATED_PATH, featureRouter);
  app.route(ROADMAP_SLUG_PATH, featureRouter);

  return app;
};
