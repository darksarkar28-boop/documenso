import { type Context, Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import {
  createF04EmbeddedSdkService,
  embeddedPublicKey,
  verifyEmbeddedSessionToken,
} from '../../../../../core/prod-batch-1/f04_embedded_sdk';
import type { FieldScorer } from '../../../../../core/prod-batch-1/f04_r38';
import type { FeatureStateRepository } from '../../../../../core/prod-batch-1/prisma_repositories';
import { sha256Hex } from '../../../../../core/prod-batch-1/shared_primitives';
import type { ProdAuthGuard, ProdRole } from '../../../../../core/prod-foundation/prod_auth_guard';
import { progressStream } from '../../../../../core/prod-foundation/progress';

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
  scorer?: FieldScorer;
  getSigningSecret: () => string;
}): Hono => {
  const service = createF04EmbeddedSdkService({
    repository: deps.repository,
    scorer: deps.scorer,
    getSigningSecret: deps.getSigningSecret,
  });

  const featureRouter = new Hono();

  featureRouter.get('/.well-known/jwks.json', (c) => {
    const key = embeddedPublicKey(deps.getSigningSecret);
    return key ? c.json({ keys: [key] }) : c.json({ error: 'KEY_UNAVAILABLE' }, 503);
  });

  featureRouter.post('/:id/verify', async (c) => {
    applyNoStoreHeaders(c);
    const auth = await authenticateRequest(c, deps.authGuard, 'manager');
    if (!auth.ok) {
      return c.json({ error: auth.code }, auth.status);
    }
    const input = z
      .object({
        token: z.string().min(1).max(16384),
        origin: z.string().url().max(2048),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success) {
      return c.json({ error: 'INVALID_REQUEST' }, 400);
    }
    const { token, origin } = input.data;
    const result = verifyEmbeddedSessionToken({
      token,
      expectedTenantId: auth.principal.tenantId,
      expectedOrigin: origin,
      getSigningSecret: deps.getSigningSecret,
    });
    if (!result.ok) {
      return c.json({ error: result.code }, 403);
    }
    const row = await deps.repository.findByIdForTenant(auth.principal.tenantId, c.req.param('id'));
    const payload = row?.payload_json as { tokenDigest?: string } | undefined;
    if (!row || row.status !== result.claims.sessionStatus || payload?.tokenDigest !== sha256Hex(token)) {
      return c.json({ error: 'SESSION_INACTIVE' }, 403);
    }
    return c.json({
      frameGrant: `${row.id}.${row.version}`,
      parentOrigin: origin,
      status: row.status,
      scope: result.claims.scope,
      documentId: result.claims.documentId,
      expiresAt: result.claims.exp,
    });
  });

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

  featureRouter.get('/:id/events', progressStream(deps, 'R33-F04'), async (c) => {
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
