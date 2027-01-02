import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createSession, generateSessionToken } from '@documenso/auth/server/lib/session/session';
import { formatSecureCookieName } from '@documenso/lib/constants/auth';
import { logger } from '@documenso/lib/utils/logger';
import { prisma } from '@documenso/prisma';
import { serve } from '@hono/node-server';
import { type Browser, chromium, expect } from '@playwright/test';
import { build } from 'esbuild';
import { Hono } from 'hono';
import { serializeSigned } from 'hono/utils/cookie';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { features } from '../../apps/remix/app/components/prod-studio/features';
import { createLiveDocumensoAuthGuard } from '../../apps/remix/server/api/prod-auth-guard';
import { csrfMiddleware } from '../../apps/remix/server/csrf-middleware';
import type { HonoEnv } from '../../apps/remix/server/router';
import { needsEnvelope, seedStudioAdmin, seedStudioEnvelope } from '../../core/prod-foundation/studio-fixtures';
import { postgresTenantPolicy, protectProductionMutations } from '../../core/prod-foundation/tenant-policy';
import { AdminStreamFixture } from './admin-document-stream-fixture';
import { verifyEmbeddedHost } from './verify-embedded-host';

const verifyAdminStream = async (browser: Browser) => {
  const markup = renderToString(createElement(AdminStreamFixture));
  const bundle = await build({
    bundle: true,
    write: false,
    jsx: 'automatic',
    stdin: {
      loader: 'tsx',
      resolveDir: process.cwd(),
      contents: `
        import {hydrateRoot} from 'react-dom/client';
        import {AdminStreamFixture} from './scripts/ci/admin-document-stream-fixture';
        hydrateRoot(document.getElementById('app'), <AdminStreamFixture />, {
          onRecoverableError() { document.body.dataset.hydrationError = 'true'; }
        });`,
    },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await page.setContent('<div id="app">' + markup + '</div>');
    await expect(page.getByRole('heading')).toHaveText('First private document');
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const click = (name: string) => page.getByRole('button', { name, exact: true }).click();
    await click('Open second');
    await expect(page.getByRole('status')).toHaveText('Loading document');
    await expect(page.getByText('First private document')).toHaveCount(0);
    await click('Reject');
    await expect(page.getByRole('alert')).toContainText('Unable to load this document');
    await expect(page.getByRole('link', { name: 'Back to documents' })).toHaveAttribute('href', '/admin/documents');
    await expect(page.locator('#app')).not.toContainText('sensitive rejection detail');
    await click('Open third');
    await expect(page.getByRole('status')).toHaveText('Loading document');
    await click('Resolve');
    await expect(page.getByRole('heading')).toHaveText('Next private document');
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.locator('body')).not.toHaveAttribute('data-hydration-error', 'true');
    expect(errors).toEqual([]);
    console.log('Admin stream SSR, hydration, rejection and navigation recovery passed');
  } finally {
    await page.close();
  }
};

const run = async () => {
  const args = process.argv.slice(3);
  const ids = args.includes('--mounted')
    ? Array.from(
        readFileSync('apps/remix/server/router.ts', 'utf8').matchAll(
          /app\.route\('\/api\/v2', createLive(F[0-9]{2})Route\(\)\);/g,
        ),
        (match) => `R33-${match[1]}`,
      )
    : args.filter((arg) => !arg.startsWith('--chromium='));
  const database = new URL(process.env.NEXT_PRIVATE_DATABASE_URL ?? '');
  if (
    !ids.length ||
    process.env.CI !== 'true' ||
    !['localhost', '127.0.0.1'].includes(database.hostname) ||
    process.argv[2] !== '--disposable'
  ) {
    throw new Error('Specify Studio feature IDs and a disposable local database in CI');
  }
  const tenantId = randomUUID();
  const secret = randomBytes(48).toString('hex');
  const env: Record<string, string> = {
    DOCUMENSO_PROD_SIGNING_SECRET: secret,
    NEXTAUTH_SECRET: randomBytes(48).toString('hex'),
    DOCUMENSO_PROD_FEATURES: ids.join(','),
    DOCUMENSO_EMBED_SIGNING_KEY: generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString(),
    DOCUMENSO_WEBHOOK_ORIGINS: 'https://example.org',
  };
  const app = new Hono<HonoEnv>();
  app.use('/api/v2/*', async (c, next) => {
    c.set('logger', logger);
    await next();
  });
  app.use('/api/v2/*', csrfMiddleware);
  app.use(
    '/api/v2/documenso/*',
    protectProductionMutations(createLiveDocumensoAuthGuard(env), postgresTenantPolicy(prisma)),
  );
  for (const id of ids) {
    if (!features.some((feature) => feature.id === id)) {
      throw new Error('Invalid Studio feature');
    }
    const code = id.slice(4);
    const batch = Math.ceil(Number(code.slice(1)) / 5);
    env[`DOCUMENSO_PROD_TENANTS_R33_${code}`] = tenantId;
    const module = await import(`../../apps/remix/server/api/prod-batch-${batch}/${code.toLowerCase()}-mount.ts`);
    app.route('/api/v2', module[`createLive${code}Route`](env));
  }
  const bundle = await build({
    bundle: true,
    write: false,
    jsx: 'automatic',
    stdin: {
      loader: 'tsx',
      resolveDir: process.cwd(),
      contents: `
    import {createRoot} from 'react-dom/client';
    import {StudioConsole} from './apps/remix/app/components/prod-studio/studio-console';
    import {features} from './apps/remix/app/components/prod-studio/features';
    const activeFeature=features.find(feature=>feature.id===location.pathname.slice(1));
    createRoot(document.getElementById('app')).render(<StudioConsole activeFeature={activeFeature} tenantId="${tenantId}"/>);`,
    },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  app.get('/bundle.js', (c) => c.body(bundle.outputFiles[0].text, 200, { 'Content-Type': 'application/javascript' }));
  app.get('/:id', (c) => c.html('<div id="app"></div><script src="/bundle.js"></script>'));
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Unable to bind loopback');
  }
  try {
    const browser = await chromium.launch({
      executablePath: args.find((arg) => arg.startsWith('--chromium='))?.slice('--chromium='.length),
    });
    try {
      if (ids.includes('R33-F21')) {
        await verifyAdminStream(browser);
      }
      const origin = `http://127.0.0.1:${address.port}`;
      process.env.NEXT_PUBLIC_WEBAPP_URL = origin;
      const { user, groupId } = await seedStudioAdmin(tenantId);
      const token = generateSessionToken();
      const session = await createSession(token, user.id, { ipAddress: '127.0.0.1', userAgent: 'Studio Playwright' });
      const name = formatSecureCookieName('sessionId');
      const signed = await serializeSigned(name, token, env.NEXTAUTH_SECRET);
      await verifyEmbeddedHost(browser);
      const page = await browser.newPage();
      await page
        .context()
        .addCookies([
          { name, value: signed.slice(name.length + 1).split(';')[0], url: origin, httpOnly: true, sameSite: 'Lax' },
        ]);
      page.on('pageerror', (error) => console.error(error.message));
      page.setDefaultTimeout(10000);
      for (const id of ids) {
        const definition = features.find((feature) => feature.id === id);
        if (!definition) {
          throw new Error('Missing definition');
        }
        await page.goto(`${origin}/${id}`);
        if (needsEnvelope(id)) {
          const binding = await seedStudioEnvelope(tenantId, user.id, id);
          const payload = page.getByLabel('Create JSON payload');
          await payload.fill(JSON.stringify({ ...JSON.parse(await payload.inputValue()), ...binding }));
        }
        const refused = await page.request.post(origin + definition.apiPath, {
          headers: { Origin: 'https://untrusted.invalid', 'x-tenant-id': tenantId },
          data: {},
        });
        expect(refused.status()).toBe(403);
        const mutation = async (method: string, path: string, label: string, status: number) => {
          const [response] = await Promise.all([
            page.waitForResponse((r) => r.request().method() === method && new URL(r.url()).pathname.startsWith(path)),
            page.getByRole('button', { name: label, exact: true }).click(),
          ]);
          expect(response.status()).toBe(status);
        };
        if (id === 'R33-F16') {
          await page.getByLabel('Grant name').fill('Release client');
          await page.getByLabel('Client language').selectOption('python');
          await page.getByLabel('Expires in days').fill('7');
        }
        await mutation('POST', definition.apiPath, `Create ${id} Record`, 201);
        await expect(page.getByText('v1', { exact: true })).toBeVisible();
        if (id === 'R33-F11') {
          await page.getByRole('button', { name: 'Refresh service metrics' }).click();
          const view = page.getByRole('region', { name: 'Measured service traffic' });
          await expect(view).toContainText(/[1-9][0-9]* requests · P95/);
          await expect(view).toContainText('OTLP disabled');
        }
        if (id === 'R33-F13') {
          await expect(page.getByRole('group', { name: 'Delivery details' })).toContainText(
            'Local only · 0/5 attempts · 0 replays',
          );
        }
        if (id === 'R33-F16') {
          await expect(page.locator('#issued-credential')).toHaveValue(/^sdk_[A-Za-z0-9_-]{43}$/);
        }
        await page.reload();
        if (id === 'R33-F16') {
          await expect(page.locator('#issued-credential')).toHaveCount(0);
        }
        if (id === 'R33-F17') {
          const catalog = page.getByRole('region', { name: 'Storage catalog' });
          await expect(catalog).toContainText('No verified archive');
          await expect(catalog).toContainText('365 days requested');
          await expect(catalog).toContainText('envelopes');
        }
        if (id === 'R33-F21') {
          await expect(page.getByRole('region', { name: 'Reported latency' })).toContainText('/reports/:id');
        }
        await page.getByRole('checkbox', { name: 'Use roadmap alias path' }).check();
        if (id === 'R33-F06') {
          await page.getByText('Calculated values', { exact: true }).click();
          await expect(page.getByText('key-01 · 100', { exact: true })).toBeVisible();
          await page.getByRole('button', { name: 'Review draft update' }).click();
          expect(JSON.parse(await page.getByLabel('Update JSON patch').inputValue())).toEqual({
            status: 'LOCKED',
            applyToDraft: true,
          });
          await page.getByRole('button', { name: 'Cancel', exact: true }).click();
        }
        if (id === 'R33-F09') {
          await page.getByRole('button', { name: 'Check my access' }).click();
          await expect(page.getByRole('status', { name: 'Permission decision' })).toContainText(
            'Denied. This policy is not bound to the signed-in user.',
          );
        }
        await page.getByRole('button', { name: 'Watch progress' }).click();
        const progress = page.getByRole('complementary', { name: 'Live progress' });
        await expect(progress).toContainText('Version 1 ·');
        await page.getByRole('button', { name: 'Update', exact: true }).click();
        if (id === 'R33-F21') {
          await page.getByRole('combobox', { name: /Benchmark status/ }).selectOption('PURGED');
        }
        if (id === 'R33-F16') {
          await expect(page.getByLabel('Grant action')).toHaveValue('ROTATING');
        }
        await mutation('PATCH', definition.aliasPath, 'Apply Patch', 200);
        await expect(page.getByText('v2', { exact: true })).toBeVisible();
        await expect(progress).toContainText('Version 2 ·');
        if (id === 'R33-F09') {
          await expect(page.getByRole('status', { name: 'Permission decision' })).toHaveCount(0);
        }
        if (id === 'R33-F21') {
          await expect(progress).toContainText('PURGED');
        }
        if (id === 'R33-F16') {
          await expect(page.locator('#issued-credential')).toHaveValue(/^sdk_[A-Za-z0-9_-]{43}$/);
        }
        await mutation('DELETE', definition.aliasPath, 'Soft Delete', 200);
        await expect(page.getByRole('button', { name: 'Soft Delete' })).toHaveCount(0);
        await expect(progress).toHaveCount(0);
        const ledger = await prisma.documensoProdUsageLedger.count({
          where: { tenant_id: tenantId, feature_code: id },
        });
        expect(ledger).toBe(1);
        console.log(id, 'passed');
      }
      const first = features.find((feature) => feature.id === ids[0]);
      if (!first) {
        throw new Error('Missing feature');
      }
      const read = () => page.request.get(origin + first.aliasPath, { headers: { 'x-tenant-id': tenantId } });
      expect((await read()).status()).toBe(200);
      await prisma.organisationGroup.update({ where: { id: groupId }, data: { organisationRole: 'MEMBER' } });
      expect((await read()).status()).toBe(403);
      await prisma.session.delete({ where: { id: session.id } });
      expect((await read()).status()).toBe(401);
      console.log('Demoted and revoked sessions denied');
    } finally {
      await browser.close();
    }
  } finally {
    server.close();
    await prisma.$disconnect();
  }
};
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
