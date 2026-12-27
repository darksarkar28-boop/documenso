import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { prisma } from '@documenso/prisma';
import { expect } from 'vitest';
import { createLiveF04Route } from '../../../apps/remix/server/api/prod-batch-1/f04-mount';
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
    return async () => {
      expect((await check('https://app.acme.example')).status).toBe(403);
    };
  },
);
