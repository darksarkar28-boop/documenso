import { prisma } from '@documenso/prisma';
import type { MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { isFeatureEnabled } from '../../../../../core/prod-foundation/feature-access';

const policy = z.object({
  documentId: z.string().min(1),
  signerEmail: z.string().min(1),
  scope: z.enum(['SIGN_ONLY', 'VIEW_AND_SIGN']),
  allowedOrigins: z.array(z.string()),
  tokenExpiresAt: z.number().int().positive(),
  tokenDigest: z.string().regex(/^[a-f0-9]{64}$/),
});

// A Studio reference narrows framing of the existing recipient link. It is
// not a credential. Always leave the signer's own authentication in place.
export const studioFramePolicy =
  (env: Record<string, string | undefined>): MiddlewareHandler =>
  async (c, next) => {
    const query = new URL(c.req.url).searchParams;
    const ids = query.getAll('studioGrant');
    const parents = query.getAll('studioParent');
    if (!ids.length && !parents.length) {
      return next();
    }
    const deny = () =>
      c.text('Signing session unavailable', 403, {
        'Content-Security-Policy': "frame-ancestors 'none'",
        'Cache-Control': 'private, no-store',
        'Referrer-Policy': 'no-referrer',
      });
    const parent = parents[0];
    const ref = /^(r33-f04_[a-f0-9-]{36})\.([1-9]\d{0,9})$/.exec(ids[0] ?? '');
    if (
      !ref ||
      ids.length !== 1 ||
      parents.length !== 1 ||
      !/^https:\/\/[a-z0-9.-]+(:[0-9]{1,5})?$/.test(parent) ||
      !URL.canParse(parent) ||
      new URL(parent).origin !== parent
    ) {
      return deny();
    }
    const token = c.req.param('token');
    if (!token || !/^[A-Za-z0-9_-]{1,512}$/.test(token)) {
      return deny();
    }
    const row = await prisma.documensoCoreF04StateF04.findUnique({
      where: { id: ref[1] },
      select: { tenant_id: true, status: true, version: true, deleted_at: true, payload_json: true },
    });
    if (
      !row ||
      row.deleted_at ||
      row.status !== 'ACTIVE' ||
      row.version !== Number(ref[2]) ||
      !isFeatureEnabled(env, 'R33-F04', row.tenant_id)
    ) {
      return deny();
    }
    const payload = policy.safeParse(row.payload_json);
    if (
      !payload.success ||
      !payload.data.allowedOrigins.includes(parent) ||
      payload.data.tokenExpiresAt <= Date.now() / 1000
    ) {
      return deny();
    }
    const doc = await prisma.envelope.findFirst({
      where: {
        id: payload.data.documentId,
        type: 'DOCUMENT',
        status: 'PENDING',
        deletedAt: null,
        team: { organisationId: row.tenant_id },
      },
      select: {
        recipients: {
          where: {
            email: { equals: payload.data.signerEmail, mode: 'insensitive' },
            role: 'SIGNER',
            documentDeletedAt: null,
          },
          take: 2,
          select: { token: true, expiresAt: true, sendStatus: true, signingStatus: true },
        },
      },
    });
    const signer = doc?.recipients[0];
    if (
      !signer ||
      doc?.recipients.length !== 1 ||
      signer.token !== token ||
      signer.sendStatus !== 'SENT' ||
      signer.signingStatus !== 'NOT_SIGNED' ||
      (signer.expiresAt && signer.expiresAt <= new Date())
    ) {
      return deny();
    }
    await next();
    // This middleware wraps securityHeadersMiddleware. The second policy is
    // enforced in addition to the normal nonce, script and stylesheet rules.
    c.res.headers.append('Content-Security-Policy', `frame-ancestors ${parent}`);
    c.res.headers.set('Referrer-Policy', 'no-referrer');
    c.res.headers.set('Cache-Control', 'private, no-store');
  };
