import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';
import { expect } from 'vitest';
import { studioFramePolicy } from '../../../apps/remix/server/api/prod-batch-1/f04-frame';
import { createLiveF04Route } from '../../../apps/remix/server/api/prod-batch-1/f04-mount';
import { signingTarget } from '../../../sdk/embedded-signing';
import { verifyStudioFeature } from '../../prod-foundation/feature-contract';

verifyStudioFeature(
  'R33-F04',
  createLiveF04Route,
  (tenants) => prisma.documensoCoreF04StateF04.deleteMany({ where: { tenant_id: { in: tenants } } }),
  {
    DOCUMENSO_EMBED_SIGNING_KEY: generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString(),
  },
  async ({ app, path, tenant, headers, created, replay, id }) => {
    const token = String(created.embeddedToken);
    expect(replay).not.toHaveProperty('embeddedToken');
    const stored = await prisma.documensoCoreF04StateF04.findFirstOrThrow({ where: { id, tenant_id: tenant } });
    expect(JSON.stringify(stored)).not.toContain(token);
    const [header, payload, signature] = token.split('.');
    const jwks = await (await app.request(`${path}/.well-known/jwks.json`)).json();
    const key = createPublicKey({ format: 'jwk', key: jwks.keys[0] });
    expect(verify(null, Buffer.from(`${header}.${payload}`), key, Buffer.from(signature, 'base64url'))).toBe(true);
    const check = (origin: string) =>
      app.request(`${path}/${id}/verify`, { method: 'POST', headers, body: JSON.stringify({ token, origin }) });
    expect((await check('https://wrong.example')).status).toBe(403);
    const confirmed = await check('https://app.acme.example');
    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toMatchObject({
      parentOrigin: 'https://app.acme.example',
      status: 'PENDING',
      frameGrant: `${id}.1`,
      documentId: expect.any(String),
      expiresAt: expect.any(Number),
    });
    const documentId = String((stored.payload_json as { documentId: string }).documentId);
    const recipient = await prisma.recipient.findFirstOrThrow({ where: { envelopeId: documentId } });
    for (const data of [
      { sendStatus: 'NOT_SENT' as const },
      { expiresAt: new Date(0) },
      { signingStatus: 'SIGNED' as const },
      { documentDeletedAt: new Date() },
    ]) {
      await prisma.recipient.update({ where: { id: recipient.id }, data });
      try {
        expect((await check('https://app.acme.example')).status).toBe(403);
      } finally {
        await prisma.recipient.update({
          where: { id: recipient.id },
          data: {
            sendStatus: recipient.sendStatus,
            expiresAt: null,
            signingStatus: recipient.signingStatus,
            documentDeletedAt: null,
          },
        });
      }
    }
    expect(
      (
        await app.request(`${path}/${id}`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify({ status: 'COMPLETED', expectedVersion: 1 }),
        })
      ).status,
    ).toBe(404);
    expect((await check('https://app.acme.example')).status).toBe(200);
    const frames = new Hono();
    frames.use(
      '/embed/sign/:token',
      studioFramePolicy({ DOCUMENSO_PROD_FEATURES: 'R33-F04', DOCUMENSO_PROD_TENANTS_R33_F04: tenant }),
    );
    frames.get('/embed/sign/:token', (c) =>
      c.text('signer', 200, { 'Content-Security-Policy': "script-src 'self'; frame-ancestors *" }),
    );
    const origin = 'https://app.acme.example';
    const session = {
      documentId,
      parentOrigin: origin,
      status: 'ACTIVE',
      scope: 'SIGN_ONLY',
      expiresAt: Math.floor(Date.now() / 1000) + 60,
      frameGrant: `${id}.2`,
    };
    const target = signingTarget('https://sign.example', origin, session, documentId, recipient.token);
    const visit = (url = target) => frames.request(url.href);
    expect((await visit()).status).toBe(403);
    return async () => {
      const accepted = await visit();
      expect(accepted.status).toBe(200);
      expect(accepted.headers.get('content-security-policy')).toContain('frame-ancestors https://app.acme.example');
      expect(accepted.headers.get('content-security-policy')).toContain("script-src 'self'");
      expect(accepted.headers.get('referrer-policy')).toBe('no-referrer');
      expect(accepted.headers.get('cache-control')).toContain('no-store');
      for (const [key, value] of [
        ['studioGrant', `${id}.1`],
        ['studioParent', 'https://app.acme.example.other.org'],
        ['studioParent', origin + '; frame-ancestors *'],
      ]) {
        const invalid = new URL(target);
        invalid.searchParams.set(key, value);
        expect((await visit(invalid)).status).toBe(403);
      }
      const wrong = new URL(target);
      wrong.pathname += '_other';
      expect((await visit(wrong)).status).toBe(403);
      const legacy = new URL(target);
      legacy.search = '';
      expect((await visit(legacy)).headers.get('content-security-policy')).toBe("script-src 'self'; frame-ancestors *");

      expect((await check('https://app.acme.example')).status).toBe(403);
    };
  },
);
