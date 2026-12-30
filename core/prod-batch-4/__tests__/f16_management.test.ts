import { randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { env as runtime } from 'node:process';
import { prisma } from '@documenso/prisma';
import { type ClientReadableStream, Metadata, type ServiceError, status } from '@grpc/grpc-js';
import { expect, it } from 'vitest';
import { sdkGrantBucket } from '../../../apps/remix/server/api/prod-batch-4/f16-mount';
import { readGrantTransition } from '../../../sdk/v1/grant-transition';
import { signProdBearerToken } from '../../prod-foundation/prod_auth_guard';
import { discoveryClient } from './discovery-client';

it('uses the authenticated Studio grant lifecycle and resumable transitions over real TLS', async () => {
  const tenant = randomUUID();
  const other = randomUUID();
  const secret = randomBytes(48).toString('hex');
  const rpc = await discoveryClient({
    DOCUMENSO_PROD_SIGNING_SECRET: secret,
    DOCUMENSO_PROD_FEATURES: 'R33-F16',
    DOCUMENSO_PROD_TENANTS_R33_F16: tenant + ',' + other,
  });
  const auth = (tenantId: string, role: 'admin' | 'viewer' = 'admin', key?: string) => {
    const token =
      key ??
      signProdBearerToken(
        {
          tenantId,
          roles: [role],
          actorId: '37',
          email: 'admin@example.org',
          exp: Math.floor(Date.now() / 1000) + 120,
        },
        secret,
      );
    const metadata = new Metadata();
    metadata.set('authorization', 'Bearer ' + token);
    metadata.set('x-tenant-id', tenantId);
    return metadata;
  };
  const call = <T = unknown>(method: string, request: object, metadata = auth(tenant)) =>
    new Promise<T>((resolve, reject) =>
      rpc.client[method](request, metadata, { deadline: Date.now() + 5000 }, (error: ServiceError | null, value: T) =>
        error ? reject(error) : resolve(value),
      ),
    );
  const watch = (id: string, afterVersion: number, metadata = auth(tenant)) =>
    new Promise<unknown>((resolve, reject) => {
      const stream: ClientReadableStream<unknown> = rpc.client.watchGrant({ id, afterVersion }, metadata, {
        deadline: Date.now() + 5000,
      });
      stream.on('error', reject);
      stream.once('data', (value) => {
        resolve(value);
        stream.cancel();
      });
      stream.once('end', () => reject(new Error('Stream ended before the transition')));
    });
  const input = { idempotencyKey: randomUUID(), grantName: 'gRPC test', sdkLanguage: 'go', scopes: ['contract:read'] };
  let bucket = '';
  try {
    await expect(call('createGrant', input, new Metadata())).rejects.toMatchObject({ code: status.UNAUTHENTICATED });
    await expect(call('createGrant', input, auth(tenant, 'viewer'))).rejects.toMatchObject({
      code: status.PERMISSION_DENIED,
    });
    await expect(call('createGrant', { ...input, rateLimitPerMin: 0 })).rejects.toMatchObject({
      code: status.INVALID_ARGUMENT,
    });
    for (const idempotencyKey of ['1234567', 'inner space', 'x'.repeat(257), 'invalidé']) {
      await expect(call('createGrant', { ...input, idempotencyKey })).rejects.toMatchObject({
        code: status.INVALID_ARGUMENT,
      });
    }
    const created = await call<{ record: { id: string }; issuedKey: string }>('createGrant', input);
    expect(created.issuedKey).toMatch(/^sdk_/);
    const { id } = created.record;
    bucket = sdkGrantBucket(tenant, id);
    expect(created.record).toMatchObject({
      tenantId: tenant,
      version: 1,
      status: 'ACTIVE',
      grantName: input.grantName,
      scopes: input.scopes,
    });
    const replay = await call('createGrant', input);
    expect(replay).toMatchObject({ replayed: true, record: { id } });
    expect(replay).not.toHaveProperty('issuedKey');
    await expect(call('getGrant', { id }, auth(other))).rejects.toMatchObject({ code: status.NOT_FOUND });
    await expect(call('getGrant', { id: '../' })).rejects.toMatchObject({ code: status.INVALID_ARGUMENT });
    await expect(call('getGrant', { id }, auth(tenant, 'admin', created.issuedKey))).rejects.toMatchObject({
      code: status.UNAUTHENTICATED,
    });
    const fetched = await call('getGrant', { id });
    expect(fetched).toMatchObject({ record: created.record, auditValid: true });
    const list = await call('listGrants', { limit: 1 });
    expect(list).toMatchObject({ items: [created.record] });
    for (const value of [list, fetched, replay]) {
      for (const sensitive of ['keyDigest', 'grantSignatureHex', created.issuedKey]) {
        expect(JSON.stringify(value)).not.toContain(sensitive);
      }
    }
    await expect(call('deleteGrant', { id })).rejects.toMatchObject({ code: status.FAILED_PRECONDITION });
    await expect(call('deleteGrant', { id, expectedVersion: 1 }, auth(other))).rejects.toMatchObject({
      code: status.NOT_FOUND,
    });
    await expect(call('createGrant', { ...input, grantName: 'conflicting replay' })).rejects.toMatchObject({
      code: status.ABORTED,
    });
    const rotate = { id, expectedVersion: 1, status: 'ROTATING' };
    await expect(call('updateGrant', rotate, auth(other))).rejects.toMatchObject({ code: status.NOT_FOUND });
    const rotated = await call<{ issuedKey: string }>('updateGrant', rotate);
    expect(rotated.issuedKey).toMatch(/^sdk_/);
    await expect(rpc.get(id, tenant, [created.issuedKey])).rejects.toMatchObject({ code: status.UNAUTHENTICATED });
    await expect(rpc.get(id, tenant, [rotated.issuedKey])).resolves.toMatchObject({ apiVersion: '1.0.0' });
    const timings: number[] = [];
    for (let index = 0; index < 100; index++) {
      const started = performance.now();
      const discovery = await rpc.get(id, tenant, [rotated.issuedKey]);
      timings.push(performance.now() - started);
      expect(discovery).toMatchObject({
        apiVersion: '1.0.0',
        contractFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
        openApiSchemaSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
    }
    const p95 = timings.sort((a, b) => a - b)[Math.ceil(timings.length * 0.95) - 1];
    const result = `TLS gRPC discovery P95 ${p95.toFixed(2)} ms over 100 PostgreSQL-backed calls`;
    if (runtime.GITHUB_STEP_SUMMARY) {
      appendFileSync(runtime.GITHUB_STEP_SUMMARY, result + '\n');
    }
    expect(p95, result).toBeLessThan(15);
    await expect(call('updateGrant', rotate)).rejects.toMatchObject({ code: status.ABORTED });
    await expect(watch(id, 1, auth(other))).rejects.toMatchObject({ code: status.NOT_FOUND });
    await expect(watch(id, 3)).rejects.toMatchObject({ code: status.ABORTED });
    await expect(watch(id, 1)).resolves.toMatchObject({
      id,
      status: 'ACTIVE',
      version: 2,
      auditChecksum: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    await expect(call('deleteGrant', { id, expectedVersion: 1 })).rejects.toMatchObject({ code: status.ABORTED });
    await expect(call('deleteGrant', { id, expectedVersion: 2 })).resolves.toMatchObject({
      deleted: true,
      ledgerPreserved: true,
    });
    await expect(call('getGrant', { id })).rejects.toMatchObject({ code: status.NOT_FOUND });
    await expect(rpc.get(id, tenant, [rotated.issuedKey])).rejects.toMatchObject({ code: status.UNAUTHENTICATED });
    expect(await prisma.documensoProdUsageLedger.count({ where: { tenant_id: tenant } })).toBe(1);
  } finally {
    rpc.close();
    const where = { tenant_id: { in: [tenant, other] } };
    await prisma.documensoApiKeyGrantsF16.deleteMany({ where });
    await prisma.documensoProdUsageLedger.deleteMany({ where });
    await prisma.$executeRaw`DELETE FROM documenso_prod_tenant_limits WHERE tenant_id IN (${tenant}, ${other}, ${bucket})`;
  }
}, 20000);

it('rejects cross-grant, noncontiguous, ambiguous or private transition frames', () => {
  const event = { id: 'grant-a', feature: 'R33-F16', version: 2, status: 'ACTIVE', auditChecksum: 'a'.repeat(64) };
  const frame = (changes = {}) => 'event: transition\nid: 2\ndata: ' + JSON.stringify({ ...event, ...changes });
  const read = (value: string) => readGrantTransition(value, 'grant-a', 1);
  expect(read(': keep-alive')).toBeNull();
  expect(read(frame())).toMatchObject({ version: 2, id: event.id });
  for (const value of [
    frame({ id: 'grant-b' }),
    frame({ version: 3 }),
    frame({ auditChecksum: '' }),
    frame({ issuedKey: 'private' }),
    frame({ feature: 'R33-F09' }),
    frame({ status: 'INVALID' }),
    frame().replace('id: 2', 'id: 1'),
    frame() + '\ndata: {}',
    frame() + '\nid: 2',
    ':'.repeat(8193),
  ]) {
    expect(() => read(value)).toThrow();
  }
});
