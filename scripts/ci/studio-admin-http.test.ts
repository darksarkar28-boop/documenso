import { once } from 'node:events';
import { appendFileSync } from 'node:fs';
import { env } from 'node:process';
import { createSession, generateSessionToken } from '@documenso/auth/server/lib/session/session';
import { getOptionalSession } from '@documenso/auth/server/lib/utils/get-session';
import { formatSecureCookieName } from '@documenso/lib/constants/auth';
import { unsafeGetEntireEnvelope } from '@documenso/lib/server-only/admin/get-entire-document';
import { isAdmin } from '@documenso/lib/utils/is-admin';
import { prisma } from '@documenso/prisma';
import { seedDraftDocument } from '@documenso/prisma/seed/documents';
import { seedUser, unseedUser } from '@documenso/prisma/seed/users';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { serializeSigned } from 'hono/utils/cookie';
import { RouterContextProvider } from 'react-router';
import { expect, it } from 'vitest';
import { adminActorId, adminMiddleware } from '../../apps/remix/app/middleware/admin';
import { authenticatedMiddleware } from '../../apps/remix/app/middleware/authenticated';
import { getAdminDocument } from '../../core/perf/edge_caching_streaming_latency_optimization_adapter';

it('measures private admin document HTTP reads with signed sessions, mutations and revocation', async () => {
  const secret = env.NEXTAUTH_SECRET;
  if (!['localhost', '127.0.0.1'].includes(new URL(env.NEXT_PRIVATE_DATABASE_URL ?? '').hostname) || !secret) {
    throw new Error('Use a local disposable database and a test session secret');
  }
  const { user, team, organisation } = await seedUser({ isAdmin: true });
  const flags = { DOCUMENSO_PROD_FEATURES: 'R33-F21', DOCUMENSO_PROD_TENANTS_R33_F21: organisation.id };
  const login = async (isEmbed: boolean) => {
    const token = generateSessionToken();
    const session = await createSession(
      token,
      user.id,
      { ipAddress: '127.0.0.1', userAgent: 'Admin HTTP' },
      { isEmbed },
    );
    const signed = await serializeSigned(formatSecureCookieName('sessionId'), token, secret);
    return { session, cookie: signed.split(';')[0] };
  };
  const app = new Hono();
  app.get('/admin/documents/:id', async (c) => {
    const id = c.req.param('id');
    const request = new Request(c.req.url, { headers: c.req.raw.headers });
    const context = new RouterContextProvider();
    const args = { request, context, params: { id }, url: new URL(request.url), pattern: '/admin/documents/:id' };
    if (c.req.query('baseline') === '1') {
      // The original parent middleware, admin middleware and layout each resolved the session.
      const { session } = await getOptionalSession(request);
      if (!session || session.isEmbed) {
        return c.redirect('/signin');
      }
      for (let i = 0; i < 2; i++) {
        const { user: actor } = await getOptionalSession(request);
        if (!actor || !isAdmin(actor)) {
          return c.redirect('/');
        }
      }
      const envelope = await unsafeGetEntireEnvelope({ id: { type: 'envelopeId', id }, type: 'DOCUMENT' });
      return c.json({ envelope });
    }
    try {
      const response = await authenticatedMiddleware(args, async () =>
        adminMiddleware(args, async () => {
          const envelope = await getAdminDocument(id, context.get(adminActorId), flags);
          return c.json({ envelope });
        }),
      );
      if (!(response instanceof Response)) {
        throw new Error('Missing admin response');
      }
      return response;
    } catch (error) {
      if (error instanceof Response) {
        return error;
      }
      throw error;
    }
  });
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  const docs: Awaited<ReturnType<typeof seedDraftDocument>>[] = [];
  try {
    if (!server.listening) {
      await once(server, 'listening');
    }
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected a loopback listener');
    }
    const origin = `http://127.0.0.1:${address.port}`;
    const { cookie, session } = await login(false);
    const sizes = [2, 4, 8, 12];
    for (const count of sizes) {
      docs.push(
        await seedDraftDocument(
          user,
          team.id,
          Array.from({ length: count }, (_, i) => `signer-${i}@example.org`),
        ),
      );
    }
    const query = (id: string, token = cookie, baseline = false) =>
      fetch(`${origin}/admin/documents/${id}?baseline=${Number(baseline)}`, {
        headers: { cookie: token },
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
      });
    const id = docs[0].id;
    expect((await query(id, '')).status).toBe(302);
    expect((await query(id, (await login(true)).cookie)).status).toBe(302);
    const samples: number[][] = [[], []];
    for (let round = 0; round < 256; round++) {
      if (round % 8 === 0) {
        const doc = docs[(round / 8) % docs.length];
        doc.title = `Changed in round ${round}`;
        await prisma.envelope.update({
          where: {
            id: doc.id,
          },
          data: {
            title: doc.title,
          },
        });
      }
      for (const mode of round % 2 ? [0, 1] : [1, 0]) {
        const results = await Promise.all(
          Array.from({ length: 8 }, async (_, i) => {
            const index = (round + i) % docs.length;
            const doc = docs[index];
            const start = performance.now();
            const response = await query(doc.id, cookie, mode === 0);
            const { envelope } = await response.json();
            samples[mode].push(performance.now() - start);
            return { response, envelope, doc, index };
          }),
        );
        // Do not charge the other concurrent requests for test assertion overhead.
        for (const { response, envelope, doc, index } of results) {
          expect(response.status).toBe(200);
          expect(envelope.title).toBe(doc.title);
          expect(envelope.recipients).toHaveLength(sizes[index]);
          if (mode === 1) {
            expect(response.headers.get('cache-control')).toBe('private, no-store');
            expect(envelope.recipients[0]).not.toHaveProperty('token');
          }
        }
      }
    }
    const [before, after] = samples.map((values) => values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]);
    const reduction = 100 * (1 - after / before);
    const summary = `Signed admin HTTP data P95 (2048 reads per mode, 4 documents, 8 concurrent): ${before.toFixed(2)} ms to ${after.toFixed(2)} ms, ${reduction.toFixed(1)}% reduction.`;
    console.log(summary);
    if (env.GITHUB_STEP_SUMMARY) {
      appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`);
    }
    await prisma.user.update({
      where: {
        id: user.id,
      },
      data: {
        roles: ['USER'],
      },
    });
    expect((await query(id)).status).toBe(302);
    await prisma.session.delete({
      where: {
        id: session.id,
      },
    });
    expect((await query(id)).headers.get('location')).toBe('/signin');
    expect(reduction).toBeGreaterThanOrEqual(40);
  } finally {
    server.close();
    await prisma.envelope.deleteMany({
      where: {
        id: { in: docs.map((doc) => doc.id) },
      },
    });
    await prisma.documentMeta.deleteMany({
      where: {
        id: { in: docs.map((doc) => doc.documentMetaId) },
      },
    });
    await prisma.documentData.deleteMany({
      where: {
        id: { in: docs.flatMap((doc) => doc.envelopeItems.map((item) => item.documentDataId)) },
      },
    });
    await unseedUser(user.id);
  }
}, 60000);
