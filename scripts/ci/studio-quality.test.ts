import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { env as processEnvironment } from 'node:process';
import { prisma } from '@documenso/prisma';
import { openApiDocument } from '@documenso/trpc/server/open-api';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { features } from '../../apps/remix/app/components/prod-studio/features';
import { createLiveDocumensoAuthGuard } from '../../apps/remix/server/api/prod-auth-guard';
import { createLiveF15Route } from '../../apps/remix/server/api/prod-batch-3/f15-mount';
import { canonicalJson } from '../../core/prod-batch-1/shared_primitives';
import { detectOpenApiContractDrift, f15CreateSchema } from '../../core/prod-batch-3/f15_ci_quality_suite';
import { qualityReporter } from '../../core/prod-batch-3/f15_reporter';
import { signProdBearerToken } from '../../core/prod-foundation/prod_auth_guard';
import { postgresTenantPolicy, protectProductionMutations } from '../../core/prod-foundation/tenant-policy';
import { studioContracts } from './studio-contracts';
import baseline from './studio-openapi-baseline.json';

const candidateContracts = studioContracts(openApiDocument);
const baselineContracts = f15CreateSchema.shape.baselineContracts.parse(baseline);

it('detects contract removals, changed operations and duplicates in the application OpenAPI schema', () => {
  const prior = candidateContracts[0];
  expect(prior).toBeDefined();
  expect(f15CreateSchema.shape.candidateContracts.safeParse([prior, prior]).success).toBe(false);
  const changed = { ...prior, responseHash: prior.responseHash === '0'.repeat(64) ? '1'.repeat(64) : '0'.repeat(64) };
  expect(detectOpenApiContractDrift(candidateContracts, [changed])).toMatchObject({
    hasBreakingDrift: true,
    hashChanges: [`${prior.method} ${prior.path}`],
    breakingRemovals: expect.arrayContaining([`${candidateContracts[1].method} ${candidateContracts[1].path}`]),
  });
});

it('measures the live tenant boundary and stores a signed CI verdict on disposable PostgreSQL', async () => {
  const database = new URL(process.env.NEXT_PRIVATE_DATABASE_URL ?? '');
  if (!['localhost', '127.0.0.1'].includes(database.hostname)) {
    throw new Error('Run with a disposable local database');
  }
  const feature = features.find((item) => item.id === 'R33-F15');
  if (!feature || typeof feature.defaultCreatePayload === 'function') {
    throw new Error('Missing quality suite contract');
  }
  const { apiPath, aliasPath } = feature;
  const commitSha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const tenantId = randomUUID();
  const others = Array.from({ length: 16 }, () => randomUUID());
  const secret = randomBytes(48).toString('hex');
  // Never expose a deployment signing key to an untrusted PR checkout.
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const env = {
    DOCUMENSO_PROD_FEATURES: 'R33-F15',
    DOCUMENSO_PROD_TENANTS_R33_F15: [tenantId, ...others].join(','),
    DOCUMENSO_PROD_SIGNING_SECRET: secret,
    DOCUMENSO_CI_VERIFICATION_KEY: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
  const policy = postgresTenantPolicy(prisma);
  const app = new Hono();
  app.use('/api/v2/documenso/*', protectProductionMutations(createLiveDocumensoAuthGuard(env), policy));
  app.route('/api/v2', createLiveF15Route(env));
  const credentials = (tenant: string) => {
    const token = signProdBearerToken(
      {
        tenantId: tenant,
        actorId: randomUUID(),
        roles: ['admin'],
        email: 'ci@example.org',
        exp: Math.floor(Date.now() / 1000) + 180,
      },
      secret,
    );
    return { 'x-tenant-id': tenant, authorization: `Bearer ${token}` };
  };
  const headers = credentials(tenantId);
  const post = (body: unknown, key = randomUUID()) =>
    app.request(apiPath, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', 'idempotency-key': key },
      body: JSON.stringify(body),
    });
  try {
    const start = await post(feature.defaultCreatePayload);
    expect(start.status).toBe(201);
    const { record } = await start.json();
    expect(record.status).toBe('UNVERIFIED');
    const idorProbes = [];
    for (const [index, tenant] of others.entries()) {
      const foreign = credentials(tenant);
      for (const [alias, path] of [apiPath, aliasPath].entries()) {
        for (const method of ['GET', 'PATCH', 'DELETE']) {
          const response = await app.request(`${path}/${record.id}`, {
            method,
            headers: {
              ...foreign,
              'content-type': 'application/json',
              'if-match': `"${record.version}"`,
            },
            body:
              method === 'PATCH'
                ? JSON.stringify({
                    expectedVersion: record.version,
                    status: 'WAIVED',
                    note: 'Foreign write must be refused',
                  })
                : undefined,
          });
          const body = await response.text();
          expect(body).not.toContain(tenantId);
          expect(body).not.toContain(record.audit_checksum);
          idorProbes.push({
            probeId: `${method}-${index}-${alias}`,
            actorTenantId: tenant,
            targetTenantId: tenantId,
            observedStatus: response.status,
          });
        }
      }
    }
    expect(idorProbes).toHaveLength(96);
    // Derive the operation order, tenant, alias, version and cursor from this
    // revision. Each seed exercises every operation, including event replay.
    const readSnapshot = () =>
      prisma.documensoCiQualitySnapshotsF15.findFirstOrThrow({
        where: { id: record.id, tenant_id: tenantId },
      });
    const original = await readSnapshot();
    for (let seed = 0; seed < 8; seed++) {
      const bytes = createHash('sha256')
        .update(commitSha + '/' + seed)
        .digest();
      const order = ['GET', 'PATCH', 'DELETE', 'WATCH']
        .map((method, i) => ({ method, rank: bytes[i] }))
        .sort((a, b) => a.rank - b.rank);
      for (const [index, { method }] of order.entries()) {
        const offset = 4 + index * 6;
        const tenant = others[bytes[offset] % others.length];
        const foreign = credentials(tenant);
        const path = bytes[offset + 1] % 2 ? aliasPath : apiPath;
        const version = bytes[offset + 2] % 2 ? record.version : record.version + 1 + bytes[offset + 3];
        const watch = method === 'WATCH';
        const target = path + '/' + record.id + (watch ? '/events' : '');
        const label = [commitSha, seed, index, method].join('/');
        for (const spoof of [false, true]) {
          const response = await app.request(target, {
            method: watch ? 'GET' : method,
            headers: {
              ...foreign,
              'x-tenant-id': spoof ? tenantId : tenant,
              'if-match': '"' + version + '"',
              'content-type': 'application/json',
              accept: watch ? 'text/event-stream' : 'application/json',
              'last-event-id': String(bytes[offset + 4]),
            },
            body:
              method === 'PATCH'
                ? JSON.stringify({ expectedVersion: version, status: 'WAIVED', note: label })
                : undefined,
          });
          expect(response.status, label).toBe(spoof ? 403 : 404);
          const body = await response.text();
          for (const value of [tenantId, record.id, record.audit_checksum]) {
            expect(body, label).not.toContain(value);
          }
          if (!spoof) {
            idorProbes.push({
              probeId: 'generated-' + seed + '-' + index + '-' + method,
              actorTenantId: tenant,
              targetTenantId: tenantId,
              observedStatus: response.status,
            });
          }
        }
        const list = await app.request(path + '?limit=' + (1 + (bytes[offset + 5] % 50)), { headers: foreign });
        expect(list.status, label).toBe(200);
        expect((await list.json()).items, label).toEqual([]);
      }
      expect(await readSnapshot(), commitSha + '/' + seed).toEqual(original);
    }
    expect(idorProbes).toHaveLength(128);
    const stored = await prisma.documensoCiQualitySnapshotsF15.findFirstOrThrow({
      where: { id: record.id, tenant_id: tenantId },
    });
    expect(stored).toMatchObject({
      version: record.version,
      status: 'UNVERIFIED',
      audit_checksum: record.audit_checksum,
    });
    const times: number[] = [];
    for (let batch = 0; batch < 10; batch++) {
      await Promise.all(
        Array.from({ length: 8 }, async (_, index) => {
          const startTime = performance.now();
          const res = await app.request(`${index % 2 === 0 ? apiPath : aliasPath}/${record.id}`, { headers });
          const value = await res.json();
          times.push(performance.now() - startTime);
          expect(res.status).toBe(200);
          expect(value).toMatchObject({ auditValid: true, record: { id: record.id, tenant_id: tenantId } });
        }),
      );
    }
    const p95LatencyMs = Number(times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1].toFixed(2));
    const report = f15CreateSchema.parse({
      commitSha,
      suiteName: 'Studio PostgreSQL read contract',
      baselineContracts,
      candidateContracts,
      idorProbes,
      p95LatencyMs,
      slaCeilingMs: 120,
    });
    const evidenceSignature = sign(null, Buffer.from(canonicalJson({ tenantId, report })), privateKey).toString(
      'base64url',
    );
    const signed = { ...report, evidenceSignature };
    const listener = serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
    await once(listener, 'listening');
    try {
      const address = listener.address();
      if (!address || typeof address === 'string') {
        throw new Error('Missing port');
      }
      const settings = {
        DOCUMENSO_CI_VERIFICATION_KEY: env.DOCUMENSO_CI_VERIFICATION_KEY,
        DOCUMENSO_CI_REPORT_TENANT: tenantId,
        DOCUMENSO_CI_REPORT_TOKEN: headers.authorization.slice(7),
        DOCUMENSO_CI_REPORT_ORIGIN: `http://127.0.0.1:${address.port}`,
      };
      const reporter = qualityReporter(settings);
      await expect(reporter.publish({ ...signed, commitSha: '0'.repeat(40) })).rejects.toThrow('Unsigned');
      await expect(
        qualityReporter({ ...settings, DOCUMENSO_CI_REPORT_TENANT: others[0] }).publish(signed),
      ).rejects.toThrow('mismatched');
      expect(() => qualityReporter({ ...settings, DOCUMENSO_CI_REPORT_ORIGIN: 'http://ci.example.org' })).toThrow();
      await expect(
        qualityReporter({ ...settings, DOCUMENSO_CI_REPORT_TOKEN: randomUUID() }).publish(signed),
      ).rejects.toThrow('reporting failed');
      expect(await reporter.publish(signed)).toBe('PASSED');
      expect(await reporter.publish(signed)).toBe('PASSED');
      expect(await prisma.documensoCiQualitySnapshotsF15.count({ where: { tenant_id: tenantId } })).toBe(2);
    } finally {
      listener.close();
    }
    const key = randomUUID();
    const result = await post(signed, key);
    expect(result.status).toBe(201);
    const outcome = await result.json();
    expect(outcome.record.payload_json.provenanceVerified).toBe(true);
    const drift = detectOpenApiContractDrift(baselineContracts, candidateContracts);
    const denied = idorProbes.filter((probe) => probe.observedStatus === 404).length;
    const summary = [
      '### Studio quality checks',
      `Revision \`${commitSha}\` on disposable PostgreSQL with a per-run signing key.`,
      `* ${candidateContracts.length} v2 operations, ${drift.hashChanges.length} changed, ${drift.breakingRemovals.length} removed, ${drift.additions.length} added.`,
      `* ${denied}/${idorProbes.length} foreign reads, writes, deletes and streams returned 404. All 32 spoofed requests returned 403 and 32 foreign lists were empty. The owner snapshot was unchanged.`,
      `* P95 was ${p95LatencyMs} ms over ${times.length} in-process reads at concurrency 8. The ceiling is 120 ms.`,
      `* Snapshot status was ${outcome.record.status}.`,
    ].join('\n');
    console.log(summary);
    if (processEnvironment.GITHUB_STEP_SUMMARY) {
      appendFileSync(processEnvironment.GITHUB_STEP_SUMMARY, `${summary}\n`);
    }
    expect(denied).toBe(idorProbes.length);
    expect(drift.breakingRemovals).toEqual([]);
    expect(drift.hashChanges).toEqual([]);
    expect(outcome.record.status).toBe('PASSED');
    expect((await post(signed, key)).status).toBe(200);
    const changed = await post({ ...signed, commitSha: '0'.repeat(40) });
    expect((await changed.json()).record.status).toBe('UNVERIFIED');
    for (let i = 0; i < 5; i++) {
      await policy.recordFailure(tenantId);
    }
    expect((await post(signed)).status).toBe(503);
  } finally {
    await prisma.documensoCiQualitySnapshotsF15.deleteMany({ where: { tenant_id: tenantId } });
    await prisma.documensoProdUsageLedger.deleteMany({ where: { tenant_id: tenantId } });
    for (const id of [tenantId, ...others]) {
      await prisma.$executeRaw`DELETE FROM documenso_prod_tenant_limits WHERE tenant_id=${id}`;
    }
  }
}, 30000);
