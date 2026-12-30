import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createSession, generateSessionToken } from '@documenso/auth/server/lib/session/session';
import { formatSecureCookieName } from '@documenso/lib/constants/auth';
import { prisma } from '@documenso/prisma';
import { seedDraftDocument } from '@documenso/prisma/seed/documents';
import { seedUser, unseedUser } from '@documenso/prisma/seed/users';
import { chromium } from '@playwright/test';
import { serializeSigned } from 'hono/utils/cookie';

const main = async () => {
  assert(process.argv.includes('--disposable') && process.env.CI === 'true');
  const origin = process.env.NEXT_PUBLIC_WEBAPP_URL ?? '';
  assert.equal(process.env.NODE_ENV, 'production');
  assert.equal(process.env.HOST, '127.0.0.1');
  assert.equal(new URL(origin).port, process.env.PORT);
  assert(process.env.NEXTAUTH_SECRET && process.env.NEXTAUTH_SECRET.length >= 32);
  assert.equal(new URL(origin).hostname, '127.0.0.1');
  assert.equal(new URL(process.env.NEXT_PRIVATE_DATABASE_URL ?? '').hostname, '127.0.0.1');
  assert.equal(new URL(process.env.NEXT_PRIVATE_DIRECT_DATABASE_URL ?? '').hostname, '127.0.0.1');
  const { user, team, organisation } = await seedUser({ isAdmin: true });
  process.env.DOCUMENSO_PROD_FEATURES = 'R33-F21';
  process.env.DOCUMENSO_PROD_TENANTS_R33_F21 = organisation.id;
  const token = generateSessionToken();
  const session = await createSession(
    token,
    user.id,
    { ipAddress: '127.0.0.1', userAgent: 'Admin page' },
    { isEmbed: false },
  );
  const cookie = await serializeSigned(formatSecureCookieName('sessionId'), token, process.env.NEXTAUTH_SECRET);
  const [name, value] = cookie.split(';')[0].split('=');
  const docs: Awaited<ReturnType<typeof seedDraftDocument>>[] = [];
  const browser = await chromium.launch({ executablePath: process.env.LOCAL_CHROME });
  try {
    for (const title of ['Alpha private', 'Bravo private']) {
      const doc = await seedDraftDocument(user, team.id, ['admin-e2e@example.org']);
      docs.push(doc);
      await prisma.envelope.update({
        where: {
          id: doc.id,
        },
        data: {
          title,
        },
      });
    }
    await import(pathToFileURL(resolve('apps/remix/build/server/main.js')).href);
    const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
    await ctx.addCookies([{ name, value, url: origin }]);
    const page = await ctx.newPage();
    page.on('pageerror', (error) => console.log('browser error', error.name, error.message.slice(0, 110)));
    const open = async (index: number, title: string) => {
      const res = await page.goto(origin + '/admin/documents/' + docs[index].id, {
        waitUntil: 'domcontentloaded',
        timeout: 12000,
      });
      console.log('Admin navigation', res?.status(), new URL(page.url()).pathname, res?.headers()['cache-control']);
      assert(res);
      assert.equal(res.status(), 200);
      assert.match(res.headers()['cache-control'] ?? '', /no-store/);
      await page.getByText(title, { exact: true }).first().waitFor({ state: 'visible', timeout: 7000 });
    };
    await open(0, 'Alpha private');
    await open(1, 'Bravo private');
    assert.equal(await page.getByText('Alpha private', { exact: true }).count(), 0);
    await prisma.envelope.update({
      where: {
        id: docs[0].id,
      },
      data: {
        title: 'Revised private',
      },
    });
    await open(0, 'Revised private');
    assert.equal(await page.getByText('Bravo private', { exact: true }).count(), 0);
    await prisma.session.delete({
      where: {
        id: session.id,
      },
    });
    const res = await page.request.get(origin + '/admin/documents/' + docs[0].id, { maxRedirects: 0 });
    assert([302, 303, 307].includes(res.status()));
    assert.match(res.headers()['location'], /signin/);
    console.log('Signed production admin page navigation, title invalidation and session revocation passed');
  } finally {
    await browser.close();
    await prisma.envelope.deleteMany({
      where: {
        id: {
          in: docs.map((d) => d.id),
        },
      },
    });
    await prisma.documentMeta.deleteMany({
      where: {
        id: {
          in: docs.map((d) => d.documentMetaId),
        },
      },
    });
    await prisma.documentData.deleteMany({
      where: {
        id: {
          in: docs.flatMap((d) => d.envelopeItems.map((i) => i.documentDataId)),
        },
      },
    });
    await unseedUser(user.id);
    await prisma.$disconnect();
  }
};
main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error('Admin navigation failed', e instanceof Error ? e.name : 'Unexpected failure');
    process.exit(1);
  });
