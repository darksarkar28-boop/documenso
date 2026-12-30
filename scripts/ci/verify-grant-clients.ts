import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { prisma } from '@documenso/prisma';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { createLiveDocumensoAuthGuard } from '../../apps/remix/server/api/prod-auth-guard';
import { createLiveF16Route, sdkGrantBucket } from '../../apps/remix/server/api/prod-batch-4/f16-mount';
import { SDK_SCHEMA_SHA256, SDK_VERSION } from '../../core/prod-batch-4/f16_contract';
import { computeFrozenContractFingerprint } from '../../core/prod-batch-4/f16_sdk_api_grants';
import { signProdBearerToken } from '../../core/prod-foundation/prod_auth_guard';
import { postgresTenantPolicy, protectProductionMutations } from '../../core/prod-foundation/tenant-policy';
import { readGrantTransition } from '../../sdk/v1/grant-transition';

async function run() {
  assert(process.argv.includes('--disposable'));
  const db = new URL(process.env.NEXT_PRIVATE_DATABASE_URL ?? '');
  assert(['localhost', '127.0.0.1'].includes(db.hostname));
  const build = resolve(process.argv[2]);
  const source = resolve(process.argv[3]);
  const { GrantsApi, ContractsApi, Configuration } = createRequire(import.meta.url)(join(build, 'ts/index.js'));
  const xTenantId = randomUUID();
  const secret = randomBytes(48).toString('hex');
  const env = {
    DOCUMENSO_PROD_SIGNING_SECRET: secret,
    DOCUMENSO_PROD_FEATURES: 'R33-F16',
    DOCUMENSO_PROD_TENANTS_R33_F16: xTenantId,
  };
  const app = new Hono();
  app.use(
    '/api/v2/documenso/*',
    protectProductionMutations(createLiveDocumensoAuthGuard(env), postgresTenantPolicy(prisma)),
  );
  app.route('/api/v2', createLiveF16Route(env));
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  const where = { tenant_id: xTenantId };
  let bucket = '';
  try {
    if (!server.listening) {
      await once(server, 'listening');
    }
    const address = server.address();
    assert(address && typeof address !== 'string');
    const basePath = `http://127.0.0.1:${address.port}`;
    const accessToken = signProdBearerToken(
      {
        tenantId: xTenantId,
        actorId: '37',
        roles: ['admin'],
        email: 'sdk-test@example.invalid',
        exp: Math.floor(Date.now() / 1000) + 120,
      },
      secret,
    );
    const grants = new GrantsApi(new Configuration({ basePath, accessToken }));
    const create = {
      xTenantId,
      idempotencyKey: randomUUID(),
      grantCreate: { grantName: 'generated-client', sdkLanguage: 'typescript', scopes: ['contract:read'] },
    };
    const issued = await grants.createGrant(create);
    const { id } = issued.record;
    const request = { id, xTenantId };
    bucket = sdkGrantBucket(xTenantId, id);
    assert(issued.issuedKey && issued.record.version === 1);
    const replay = await grants.createGrant(create);
    assert(replay.replayed && !replay.issuedKey && replay.record.id === id);
    assert.equal((await grants.listGrants({ xTenantId, limit: 1 })).items[0].id, id);
    assert.equal((await grants.getGrant(request)).record.status, 'ACTIVE');
    const contract = (key: string) => new ContractsApi(new Configuration({ basePath, accessToken: key }));
    const expected = {
      apiVersion: SDK_VERSION,
      openApiSchemaSha256: SDK_SCHEMA_SHA256,
      contractFingerprint: computeFrozenContractFingerprint(SDK_VERSION, SDK_SCHEMA_SHA256, ['contract:read']),
    };
    const original = contract(issued.issuedKey);
    const denied = (status: number) => (err: { response?: Response }) => err.response?.status === status;
    await assert.rejects(original.getGrantContract({ ...request, xTenantId: randomUUID() }), denied(401));
    const samples: number[] = [];
    for (let i = 0; i < 100; i++) {
      const start = performance.now();
      const result = await original.getGrantContract(request);
      samples.push(performance.now() - start);
      assert.deepEqual(result, expected);
    }
    const p95 = samples.sort((a, b) => a - b)[94];
    const summary = `F16 discovery P95 ${p95.toFixed(2)} ms for 100 generated HTTP calls including tenant, key, scope and PostgreSQL quota checks.`;
    console.log(summary);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
    }
    const clients = [
      ['Go', join(build, 'discovery'), []],
      [
        'Java',
        'java',
        ['-cp', [join(source, 'java/target/classes'), join(source, 'java/target/lib/*'), build].join(':'), 'Discovery'],
      ],
      ['Python', 'python3', ['sdk/v1/examples/discovery.py']],
    ] as const;
    for (const [language, executable, args] of clients) {
      await promisify(execFile)(executable, [...args], {
        timeout: 15000,
        // The app augments ProcessEnv with required secrets. Child clients must not inherit them.
        env: {
          PATH: process.env.PATH,
          PYTHONDONTWRITEBYTECODE: '1',
          PYTHONPATH: [join(source, 'python'), join(build, 'python')].join(':'),
          SDK_ORIGIN: basePath,
          SDK_TENANT: xTenantId,
          SDK_ID: id,
          SDK_KEY: issued.issuedKey,
          SDK_FINGERPRINT: expected.contractFingerprint,
          SDK_DIGEST: SDK_SCHEMA_SHA256,
        } as unknown as NodeJS.ProcessEnv,
      });
      console.log(`${language} discovery and foreign tenant rejection passed`);
    }
    const rotation = { ...request, ifMatch: '"1"', grantUpdate: { expectedVersion: 1, status: 'ROTATING' } };
    await assert.rejects(grants.updateGrant({ ...rotation, ifMatch: '"99"' }), denied(409));
    await assert.rejects(grants.updateGrant({ ...rotation, ifMatch: '1' }), denied(400));
    await assert.rejects(grants.listGrants({ xTenantId, limit: 0 }), denied(400));
    assert.deepEqual(await original.getGrantContract(request), expected);
    const updated = await grants.updateGrant(rotation);
    assert(updated.issuedKey && updated.record.version === 2);
    await assert.rejects(original.getGrantContract(request), denied(401));
    const replacement = contract(updated.issuedKey);
    assert.deepEqual(await replacement.getGrantContract(request), expected);
    await assert.rejects(grants.updateGrant(rotation), denied(409));
    const stream = new GrantsApi(
      new Configuration({ basePath, accessToken, headers: { Accept: 'text/event-stream' } }),
    );
    const watch = await stream.watchGrantRaw({ ...request, lastEventID: '1' }, { signal: AbortSignal.timeout(5000) });
    const reader = watch.raw.body.getReader();
    try {
      let content = '';
      while (!content.includes('\n\n')) {
        const { value, done } = await reader.read();
        assert(!done);
        content += new TextDecoder().decode(value);
        assert(content.length < 8192);
      }
      assert.match(content, /^id: 2$/m);
      assert.match(content, /"status":"ACTIVE"/);
      const event = readGrantTransition(content.split('\n\n')[0], id, 1);
      assert(event && event.id === id && event.version === 2 && event.status === 'ACTIVE');
    } finally {
      await reader.cancel();
    }
    const deleted = await grants.deleteGrant({ ...request, ifMatch: '"2"' });
    assert(deleted.deleted && deleted.ledgerPreserved);
    await assert.rejects(replacement.getGrantContract(request), denied(401));
    assert.equal(await prisma.documensoProdUsageLedger.count({ where }), 1);
    console.log('TypeScript all seven operations, replay, rotation, resume and deletion passed');
    assert(p95 < 15, summary);
  } finally {
    server.close();
    await prisma.documensoApiKeyGrantsF16.deleteMany({ where });
    await prisma.documensoProdUsageLedger.deleteMany({ where });
    await prisma.$executeRaw`DELETE FROM documenso_prod_tenant_limits WHERE tenant_id IN (${xTenantId},${bucket})`;
    await prisma.$disconnect();
  }
}

run().catch((error: unknown) => {
  // Generated clients can include the entire authenticated request on failure.
  console.error(
    error instanceof Error ? error.name : 'SDK failure',
    error instanceof Error
      ? error.stack
          ?.split('\n')
          .filter((line) => line.startsWith('    at '))
          .slice(0, 4)
      : '',
  );
  process.exitCode = 1;
});
