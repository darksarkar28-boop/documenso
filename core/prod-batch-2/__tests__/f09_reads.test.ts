import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { createLiveDocumensoAuthGuard } from '../../../apps/remix/server/api/prod-auth-guard';
import { createLiveF09Route } from '../../../apps/remix/server/api/prod-batch-2/f09-mount';
import { checkSpicePermission } from '../../../auth/rebac/r22_authzed_rebac_tenant_isolation_adapter';
import { signProdBearerToken } from '../../prod-foundation/prod_auth_guard';
import { seedStudioAdmin, seedStudioEnvelope } from '../../prod-foundation/studio-fixtures';
import { postgresTenantPolicy, protectProductionMutations } from '../../prod-foundation/tenant-policy';
import { createSpiceReader } from '../f09_spicedb';

it('binds cached viewer permissions to a live membership, version, subject and ZedToken', async () => {
  const tenantId = randomUUID();
  const { user, groupId, cleanup } = await seedStudioAdmin(tenantId);
  const secret = randomBytes(48).toString('hex');
  const key = randomBytes(32).toString('hex');
  let mode = 'allow';
  const requests: unknown[] = [];
  const server = createServer(async (req, res) => {
    let json = '';
    for await (const part of req) {
      json += part;
    }
    if (req.headers.authorization !== 'Bearer ' + key || req.url !== '/v1/permissions/check') {
      res.writeHead(401).end();
      return;
    }
    requests.push(JSON.parse(json).consistency);
    if (mode === 'outage') {
      res.writeHead(503).end();
      return;
    }
    if (mode === 'revoke') {
      await prisma.organisationGroup.update({
        where: {
          id: groupId,
        },
        data: {
          organisationRole: 'MEMBER',
        },
      });
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        permissionship:
          mode === 'allow' || mode === 'revoke' ? 'PERMISSIONSHIP_HAS_PERMISSION' : 'PERMISSIONSHIP_NO_PERMISSION',
        checkedAt: { token: 'rev-' + requests.length },
      }),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('No listener');
    }
    const env = {
      DOCUMENSO_PROD_SIGNING_SECRET: secret,
      DOCUMENSO_PROD_FEATURES: 'R33-F09',
      DOCUMENSO_PROD_TENANTS_R33_F09: tenantId,
      DOCUMENSO_SPICEDB_TOKEN: key,
      DOCUMENSO_SPICEDB_ORIGIN: `http://127.0.0.1:${address.port}`,
    };
    const { documentId } = await seedStudioEnvelope(tenantId, user.id, 'R33-F03');
    const actorId = String(user.id);
    const bearer = signProdBearerToken(
      { tenantId, actorId, email: user.email, roles: ['admin'], exp: Math.floor(Date.now() / 1000) + 120 },
      secret,
    );
    const headers = { authorization: 'Bearer ' + bearer, 'x-tenant-id': tenantId, 'content-type': 'application/json' };
    const route = new Hono();
    route.use(
      '/api/v2/documenso/*',
      protectProductionMutations(createLiveDocumensoAuthGuard(env), postgresTenantPolicy(prisma)),
    );
    route.route('/api/v2', createLiveF09Route(env));
    const path = '/api/v2/documenso/rebac-isolation';
    const tuple = {
      objectId: documentId,
      namespace: 'envelope',
      relation: 'viewer',
      subjectId: actorId,
      subjectType: 'user',
    };
    const create = await route.request(path, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ ...tuple, effect: 'ALLOW' }),
    });
    expect(create.status, create.ok ? '' : await create.clone().text()).toBe(201);
    const {
      record: { id },
    } = await create.json();
    const check = (token?: string) =>
      route.request(`${path}/${id}/check`, {
        headers: token === undefined ? headers : { ...headers, 'x-documenso-zed-token': token },
      });
    expect(await (await check()).json()).toMatchObject({ allowed: true, checkedAt: 'rev-1' });
    expect(await (await check('rev-1')).json()).toMatchObject({ allowed: true, checkedAt: 'rev-1' });
    expect((await check('one,two')).status).toBe(400);
    expect(requests).toEqual([{ fullyConsistent: true }]);
    mode = 'deny';
    expect(await (await check('rev-2')).json()).toMatchObject({ allowed: false });
    expect(requests.at(-1)).toEqual({ atLeastAsFresh: { token: 'rev-2' } });
    mode = 'outage';
    const beforeOutage = requests.length;
    expect((await check('rev-1')).status).toBe(503);
    expect(requests.slice(beforeOutage)).toEqual(
      Array.from({ length: 4 }, () => ({ atLeastAsFresh: { token: 'rev-1' } })),
    );
    mode = 'allow';
    const restored = await (await check()).json();
    expect(restored.allowed).toBe(true);
    let clock = 100;
    const read = createSpiceReader(() => clock);
    const input = { ...tuple, tenantId };
    const fresh = await read(input, env, secret, 'v1');
    if (fresh.status !== 200) {
      throw new Error('Unexpected denial');
    }
    const token = fresh.body.checkedAt;
    const count = requests.length;
    const rotated = { ...env, DOCUMENSO_SPICEDB_TOKEN: randomBytes(32).toString('hex') };
    expect((await read(input, rotated, secret, 'v1', token)).status).toBe(503);
    clock += 59999;
    expect(await read(input, env, secret, 'v1', token)).toEqual(fresh);
    expect(requests).toHaveLength(count);
    clock++;
    await read(input, env, secret, 'v1', token);
    await read(input, env, secret, 'v2', token);
    await read({ ...input, subjectId: 'other' }, env, secret, 'v1', token);
    await read({ ...input, tenantId: 'other' }, env, secret, 'v1', token);
    await read({ ...input, relation: 'editor' }, env, secret, 'v1', token);
    expect(requests).toHaveLength(count + 5);
    expect(requests.at(-1)).toEqual({ fullyConsistent: true });
    mode = 'revoke';
    expect(await (await check()).json()).toMatchObject({
      allowed: false,
      reason: 'UNBOUND_RESOURCE',
    });
    expect(await (await check(restored.checkedAt)).json()).toMatchObject({
      allowed: false,
      reason: 'UNBOUND_RESOURCE',
    });
    expect(requests).toHaveLength(count + 6);
  } finally {
    server.closeAllConnections();
    server.close();
    const where = { tenant_id: tenantId };
    await prisma.documensoReliabilityIncidentsF09.deleteMany({ where });
    await prisma.documensoProdUsageLedger.deleteMany({ where });
    await prisma.$executeRaw`DELETE FROM documenso_prod_tenant_limits WHERE tenant_id=${tenantId}`;
    await cleanup();
  }
}, 20000);

it('opens only the failing tenant and requires a single healthy probe plus a fresh decision', async () => {
  let clock = 1000;
  let checks = 0;
  let healthy = false;
  const probes: boolean[] = [];
  const server = createServer((req, res) => {
    if (req.url === '/healthz') {
      probes.push(Boolean(req.headers.authorization));
      res.writeHead(healthy ? 204 : 503).end();
      return;
    }
    checks++;
    if (!healthy) {
      res.writeHead(503, { 'Retry-After': '30' }).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        permissionship: 'PERMISSIONSHIP_NO_PERMISSION',
        checkedAt: { token: 'fresh' },
      }),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Loopback required');
    }
    const env = {
      DOCUMENSO_SPICEDB_ORIGIN: 'http://127.0.0.1:' + address.port,
      DOCUMENSO_SPICEDB_TOKEN: randomBytes(32).toString('hex'),
    };
    const check = (tenantId = 'tenant-a') =>
      checkSpicePermission(
        {
          tenantId,
          namespace: 'envelope',
          objectId: 'doc',
          subjectType: 'user',
          subjectId: '7',
          relation: 'editor',
        },
        env,
        undefined,
        undefined,
        () => clock,
      );
    await check();
    clock += 30001;
    for (let attempt = 0; attempt < 5; attempt++) {
      expect((await check()).status).toBe(503);
    }
    expect(checks).toBe(6);
    await check();
    expect(checks).toBe(6);
    await check('tenant-b');
    expect(checks).toBe(7);
    clock += 15000;
    expect((await check()).status).toBe(503);
    expect(probes).toEqual([false]);
    healthy = true;
    clock += 14999;
    expect((await check()).status).toBe(503);
    clock++;
    const [fresh, competing] = await Promise.all([check(), check()]);
    expect(competing.status).toBe(503);
    expect(fresh).toMatchObject({ status: 200, body: { allowed: false, checkedAt: 'fresh' } });
    expect(probes).toEqual([false, false]);
    expect(checks).toBe(8);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
