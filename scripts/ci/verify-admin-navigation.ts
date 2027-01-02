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
    // Hono resolves build/client from the process directory. Starting in the
    // monorepo root serves SSR HTML but loses the client and CSS bundles.
    process.chdir(resolve('apps/remix'));
    await import(pathToFileURL(resolve('build/server/main.js')).href);
    const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
    await ctx.addCookies([{ name, value, url: origin }]);
    const page = await ctx.newPage();
    let codeLoaded = false;
    let stylesLoaded = false;
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.name));
    page.on('response', (response) => {
      const asset = new URL(response.url());
      if (asset.origin !== origin || !asset.pathname.startsWith('/assets/')) {
        return;
      }
      const type = response.headers()['content-type'] ?? '';
      if (!response.ok()) {
        errors.push('asset HTTP ' + response.status());
      }
      if (asset.pathname.endsWith('.js') && type.includes('javascript')) {
        codeLoaded = true;
      }
      if (asset.pathname.endsWith('.css') && type.includes('text/css')) {
        stylesLoaded = true;
      }
    });
    const open = async (index: number, title: string) => {
      const started = performance.now();
      const res = await page.goto(origin + '/admin/documents/' + docs[index].id, {
        waitUntil: 'domcontentloaded',
        timeout: 12000,
      });
      const firstByte = await page.evaluate(() => {
        const entry = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming;
        return entry.responseStart - entry.requestStart;
      });
      assert(res);
      assert.equal(res.status(), 200);
      assert.match(res.headers()['cache-control'] ?? '', /no-store/);
      await page.getByText(title, { exact: true }).first().waitFor({ state: 'visible', timeout: 7000 });
      return { visible: performance.now() - started, firstByte };
    };
    await open(0, 'Alpha private');
    await page.waitForLoadState('load', { timeout: 12000 });
    assert(codeLoaded && stylesLoaded, 'Expected JavaScript and stylesheet assets');
    assert.deepEqual(errors, []);
    const audit = page.getByRole('button', { name: 'View Audit Logs' });
    await audit.click({ timeout: 5000 });
    await page.getByRole('button', { name: 'View Audit Logs', expanded: true }).waitFor({ timeout: 5000 });
    console.log('Signed admin page assets and interactive audit panel passed');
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
    if (process.argv.includes('--timing')) {
      const measured = {
        baseline: [] as Awaited<ReturnType<typeof open>>[],
        rollout: [] as Awaited<ReturnType<typeof open>>[],
      };
      const titles = ['Revised private', 'Bravo private'];
      // Each pair uses the same document and session. Alternate order to
      // balance browser warm-up, and exclude only the four warm-up pairs.
      try {
        for (let pair = 0; pair < 36; pair++) {
          const index = pair % titles.length;
          const order = pair % 4 < 2 ? (['baseline', 'rollout'] as const) : (['rollout', 'baseline'] as const);
          for (const mode of order) {
            process.env.DOCUMENSO_PROD_FEATURES = mode === 'rollout' ? 'R33-F21' : '';
            const sample = await open(index, titles[index]);
            assert(sample.firstByte > 0);
            assert.equal(await page.getByText(titles[1 - index], { exact: true }).count(), 0);
            if (pair >= 4) {
              measured[mode].push(sample);
            }
          }
        }
      } finally {
        process.env.DOCUMENSO_PROD_FEATURES = 'R33-F21';
      }
      for (const metric of ['firstByte', 'visible'] as const) {
        const p95 = (samples: typeof measured.baseline) => {
          assert.equal(samples.length, 32);
          return samples.map((sample) => sample[metric]).sort((a, b) => a - b)[Math.ceil(0.95 * samples.length) - 1];
        };
        const before = p95(measured.baseline);
        const after = p95(measured.rollout);
        console.log(
          'Signed page P95',
          metric,
          before.toFixed(2),
          'ms to',
          after.toFixed(2),
          'ms, reduction',
          (100 * (1 - after / before)).toFixed(2) + '%',
        );
      }
    }
    assert.deepEqual(errors, []);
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
    console.error(
      'Admin navigation failed',
      e instanceof Error ? [e.name, e.message.split('\n')[0].slice(0, 120)] : 'Unexpected failure',
    );
    process.exit(1);
  });
