import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { prisma } from '@documenso/prisma';
import { serve } from '@hono/node-server';
import { chromium, expect } from '@playwright/test';
import { build } from 'esbuild';
import { Hono } from 'hono';
import { features } from '../../apps/remix/app/components/prod-studio/features';
import { createLiveDocumensoAuthGuard } from '../../apps/remix/server/api/prod-auth-guard';
import { signProdBearerToken } from '../../core/prod-foundation/prod_auth_guard';
import { postgresTenantPolicy, protectProductionMutations } from '../../core/prod-foundation/tenant-policy';

const run = async () => {
  const args = process.argv.slice(3);
  const ids = args.filter((arg) => !arg.startsWith('--chromium='));
  const database = new URL(process.env.NEXT_PRIVATE_DATABASE_URL ?? '');
  if (
    !ids.length ||
    !process.env.CI ||
    !['localhost', '127.0.0.1'].includes(database.hostname) ||
    process.argv[2] !== '--disposable'
  ) {
    throw new Error('Specify Studio feature IDs and a disposable local database in CI');
  }
  const tenantId = randomUUID();
  const secret = randomBytes(48).toString('hex');
  const env: Record<string, string> = {
    DOCUMENSO_PROD_SIGNING_SECRET: secret,
    DOCUMENSO_PROD_FEATURES: ids.join(','),
    DOCUMENSO_EMBED_SIGNING_KEY: generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString(),
    DOCUMENSO_WEBHOOK_ORIGINS: 'https://example.org',
  };
  const token = signProdBearerToken(
    { tenantId, actorId: '1', roles: ['admin'], email: 'admin@example.org', exp: Math.floor(Date.now() / 1000) + 600 },
    secret,
  );
  const app = new Hono();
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
      const page = await browser.newPage({ extraHTTPHeaders: { Authorization: `Bearer ${token}` } });
      page.on('pageerror', (error) => console.error(error.message));
      page.setDefaultTimeout(10000);
      for (const id of ids) {
        const definition = features.find((feature) => feature.id === id);
        if (!definition) {
          throw new Error('Missing definition');
        }
        await page.goto(`http://127.0.0.1:${address.port}/${id}`);
        const mutation = async (method: string, path: string, label: string, status: number) => {
          const [response] = await Promise.all([
            page.waitForResponse((r) => r.request().method() === method && new URL(r.url()).pathname.startsWith(path)),
            page.getByRole('button', { name: label, exact: true }).click(),
          ]);
          expect(response.status()).toBe(status);
        };
        await mutation('POST', definition.apiPath, `Create ${id} Record`, 201);
        await expect(page.getByText('v1', { exact: true })).toBeVisible();
        await page.reload();
        await page.getByRole('checkbox', { name: 'Use roadmap alias path' }).check();
        await page.getByRole('button', { name: 'Update', exact: true }).click();
        await mutation('PATCH', definition.aliasPath, 'Apply Patch', 200);
        await expect(page.getByText('v2', { exact: true })).toBeVisible();
        await mutation('DELETE', definition.aliasPath, 'Soft Delete', 200);
        await expect(page.getByRole('button', { name: 'Soft Delete' })).toHaveCount(0);
        const ledger = await prisma.documensoProdUsageLedger.count({
          where: { tenant_id: tenantId, feature_code: id },
        });
        expect(ledger).toBe(1);
        console.log(id, 'passed');
      }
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
