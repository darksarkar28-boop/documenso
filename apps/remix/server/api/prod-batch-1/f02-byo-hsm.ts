import type { Context } from 'hono';
import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { createF02ByoHsmService, f02CreateSchema, f02UpdateSchema } from '../../../../../core/prod-batch-1/f02_byo_hsm';
import type { FeatureStateRepository } from '../../../../../core/prod-batch-1/prisma_repositories';
import type { ProdAuthGuard, ProdAuthHeaders, ProdRole } from '../../../../../core/prod-foundation/prod_auth_guard';
import { progressStream } from '../../../../../core/prod-foundation/progress';

export type F02ByoHsmRouteDeps = {
  authGuard: ProdAuthGuard;
  repository: FeatureStateRepository;
  trust?: Record<string, string | undefined>;
  getSigningSecret: () => string;
};

const DEDICATED_PATH = '/documenso/byo-hsm';
const ROADMAP_ALIAS_PATH = '/documenso/byo-hsm-rfc-3161-cryptographic-sealing';

const extractAuthHeaders = (c: Context): ProdAuthHeaders => {
  return {
    authorization: c.req.header('authorization') ?? null,
    apiKey: c.req.header('x-api-key') ?? null,
    cookie: c.req.header('cookie') ?? null,
    requestedTenantId: c.req.header('x-tenant-id') ?? null,
  };
};

const authenticateRequest = async (c: Context, authGuard: ProdAuthGuard, requiredRole: ProdRole) => {
  return await authGuard.authenticate(extractAuthHeaders(c), { requiredRole });
};

const parseLimitParam = (rawLimit: string | undefined): number => {
  if (!rawLimit) {
    return 50;
  }

  const parsed = Number.parseInt(rawLimit, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return 50;
  }

  return Math.min(parsed, 100);
};

export const createF02ByoHsmRoute = (deps: F02ByoHsmRouteDeps): Hono => {
  const service = createF02ByoHsmService({
    repository: deps.repository,
    trust: deps.trust,
    getSigningSecret: deps.getSigningSecret,
  });

  const featureRouter = new Hono();

  featureRouter.post('/', async (c) => {
    const auth = await authenticateRequest(c, deps.authGuard, 'member');
    if (!auth.ok) {
      c.header('Cache-Control', 'no-store');
      return c.json(
        {
          ok: false,
          code: auth.code,
          message: auth.message,
        },
        auth.status as ContentfulStatusCode,
      );
    }

    const idempotencyKey = c.req.header('idempotency-key')?.trim() ?? c.req.header('x-idempotency-key')?.trim() ?? '';

    if (idempotencyKey.length === 0) {
      c.header('Cache-Control', 'no-store');
      return c.json(
        {
          ok: false,
          code: 'MISSING_IDEMPOTENCY_KEY',
          message: 'Header "idempotency-key" is required',
        },
        400 as ContentfulStatusCode,
      );
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      c.header('Cache-Control', 'no-store');
      return c.json(
        {
          ok: false,
          code: 'INVALID_JSON',
          message: 'Request body must be valid JSON',
        },
        400 as ContentfulStatusCode,
      );
    }

    const parsed = f02CreateSchema.safeParse(rawBody);
    if (!parsed.success) {
      c.header('Cache-Control', 'no-store');
      return c.json(
        {
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'Invalid BYO-HSM seal payload',
          issues: parsed.error.issues,
        },
        400 as ContentfulStatusCode,
      );
    }

    const result = await service.createSeal(auth.principal, parsed.data, idempotencyKey);
    c.header('Cache-Control', 'no-store');
    return c.json(result, result.status as ContentfulStatusCode);
  });

  featureRouter.get('/', async (c) => {
    const auth = await authenticateRequest(c, deps.authGuard, 'viewer');
    if (!auth.ok) {
      c.header('Cache-Control', 'no-store');
      return c.json(
        {
          ok: false,
          code: auth.code,
          message: auth.message,
        },
        auth.status as ContentfulStatusCode,
      );
    }

    const limit = parseLimitParam(c.req.query('limit'));
    const result = await service.listSeals(auth.principal, limit);
    c.header('Cache-Control', 'no-store');
    return c.json(result, result.status as ContentfulStatusCode);
  });

  featureRouter.get('/:id', async (c) => {
    const auth = await authenticateRequest(c, deps.authGuard, 'viewer');
    if (!auth.ok) {
      c.header('Cache-Control', 'no-store');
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
    const result = await service.getSeal(auth.principal, id);
    c.header('Cache-Control', 'no-store');
    return c.json(result, result.status as ContentfulStatusCode);
  });

  featureRouter.patch('/:id', async (c) => {
    const auth = await authenticateRequest(c, deps.authGuard, 'member');
    if (!auth.ok) {
      c.header('Cache-Control', 'no-store');
      return c.json(
        {
          ok: false,
          code: auth.code,
          message: auth.message,
        },
        auth.status as ContentfulStatusCode,
      );
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      c.header('Cache-Control', 'no-store');
      return c.json(
        {
          ok: false,
          code: 'INVALID_JSON',
          message: 'Request body must be valid JSON',
        },
        400 as ContentfulStatusCode,
      );
    }

    const parsed = f02UpdateSchema.safeParse(rawBody);
    if (!parsed.success) {
      c.header('Cache-Control', 'no-store');
      return c.json(
        {
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'Invalid BYO-HSM seal update payload',
          issues: parsed.error.issues,
        },
        400 as ContentfulStatusCode,
      );
    }

    const id = c.req.param('id');
    const result = await service.updateSeal(auth.principal, id, parsed.data);
    c.header('Cache-Control', 'no-store');
    return c.json(result, result.status as ContentfulStatusCode);
  });

  featureRouter.delete('/:id', async (c) => {
    const auth = await authenticateRequest(c, deps.authGuard, 'manager');
    if (!auth.ok) {
      c.header('Cache-Control', 'no-store');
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
    const result = await service.deleteSeal(auth.principal, id);
    c.header('Cache-Control', 'no-store');
    return c.json(result, result.status as ContentfulStatusCode);
  });

  featureRouter.get('/:id/events', progressStream(deps, 'R33-F02'), async (c) => {
    const auth = await authenticateRequest(c, deps.authGuard, 'viewer');
    if (!auth.ok) {
      c.header('Cache-Control', 'no-store');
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
    const result = await service.getSeal(auth.principal, id);
    if (!result.ok) {
      c.header('Cache-Control', 'no-store');
      return c.json(result, result.status as ContentfulStatusCode);
    }

    return new Response(result.sseFrame, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
      },
    });
  });

  const app = new Hono();
  app.route(DEDICATED_PATH, featureRouter);
  app.route(ROADMAP_ALIAS_PATH, featureRouter);

  return app;
};
