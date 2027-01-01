import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';
import { createLiveDocumensoAuthGuard } from '../../apps/remix/server/api/prod-auth-guard';
import { createLiveF09Route } from '../../apps/remix/server/api/prod-batch-2/f09-mount';
import { envelopeWriteDecision } from '../../auth/rebac/r22_authzed_rebac_tenant_isolation_adapter';
import { spiceObject } from '../../core/prod-batch-2/f09_spicedb';
import { signProdBearerToken } from '../../core/prod-foundation/prod_auth_guard';
import { seedStudioAdmin, seedStudioEnvelope } from '../../core/prod-foundation/studio-fixtures';
import { postgresTenantPolicy, protectProductionMutations } from '../../core/prod-foundation/tenant-policy';

const run = async () => {
  const database = new URL(process.env.NEXT_PRIVATE_DATABASE_URL ?? '');
  const endpoint = new URL(process.env.DOCUMENSO_SPICEDB_ORIGIN ?? '');
  const key = process.env.DOCUMENSO_SPICEDB_TOKEN;
  if (
    process.env.CI !== 'true' ||
    process.argv[2] !== '--disposable' ||
    !key ||
    !['localhost', '127.0.0.1'].includes(database.hostname) ||
    endpoint.hostname !== '127.0.0.1' ||
    endpoint.protocol !== 'http:' ||
    !endpoint.port
  ) {
    throw new Error('Use disposable local services in CI');
  }
  const send = async (path: string, data: unknown) => {
    const response = await fetch(new URL(path, endpoint), {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(2000),
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    if (!response.ok) {
      throw new Error(`SpiceDB fixture failed on ${path} with ${response.status}`);
    }
    return response.json();
  };
  const schema = 'definition user {}\ndefinition envelope {\n  relation viewer: user\n  relation editor: user\n}';
  for (let attempt = 0; ; attempt++) {
    try {
      await send('/v1/schema/write', { schema });
      break;
    } catch (err) {
      if (attempt >= 20) {
        throw err;
      }
      await sleep(500);
    }
  }
  const tenantId = randomUUID();
  const { user, groupId, cleanup } = await seedStudioAdmin(tenantId);
  const where = { tenant_id: tenantId };
  try {
    const { documentId } = await seedStudioEnvelope(tenantId, user.id, 'R33-F03');
    const actorId = String(user.id);
    const secret = randomBytes(48).toString('hex');
    const env = {
      DOCUMENSO_PROD_SIGNING_SECRET: secret,
      DOCUMENSO_PROD_FEATURES: 'R33-F09',
      DOCUMENSO_PROD_TENANTS_R33_F09: tenantId,
      DOCUMENSO_SPICEDB_TOKEN: key,
      DOCUMENSO_SPICEDB_ORIGIN: endpoint.origin,
    };
    const app = new Hono();
    app.use(
      '/api/v2/documenso/*',
      protectProductionMutations(createLiveDocumensoAuthGuard(env), postgresTenantPolicy(prisma)),
    );
    app.route('/api/v2', createLiveF09Route(env));
    const bearer = signProdBearerToken(
      { actorId, tenantId, roles: ['admin'], email: user.email, exp: Math.floor(Date.now() / 1000) + 120 },
      secret,
    );
    const headers = { authorization: `Bearer ${bearer}`, 'x-tenant-id': tenantId, 'content-type': 'application/json' };
    const path = '/api/v2/documenso/rebac-isolation';
    const alias = '/api/v2/documenso/r22-authzed-rebac-tenant-isolation';
    const create = async (extra = {}) => {
      const res = await app.request(path, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': randomUUID() },
        body: JSON.stringify({
          subjectType: 'user',
          subjectId: actorId,
          namespace: 'envelope',
          objectId: documentId,
          relation: 'viewer',
          effect: 'ALLOW',
          ...extra,
        }),
      });
      assert.equal(res.status, 201);
      const data = await res.json();
      assert.equal(data.decision.allowed, false);
      return String(data.record.id);
    };
    const id = await create();
    const check = async (reason: string, allowed = false, record = id, status = 200, base = alias) => {
      const response = await app.request(`${base}/${record}/check`, {
        headers: { ...headers, 'x-forwarded-for': '192.0.2.1', 'x-mfa-verified': 'true' },
      });
      assert.equal(response.status, status);
      const result = await response.json();
      assert.equal(result.allowed, allowed);
      assert.equal(result.reason, reason);
      if (allowed) {
        assert.ok(result.checkedAt?.length);
      }
    };
    const change = (operation: string, tenant = tenantId, relation = 'viewer') =>
      send('/v1/relationships/write', {
        updates: [
          {
            operation,
            relationship: {
              resource: spiceObject(tenant, 'envelope', documentId),
              relation,
              subject: { object: spiceObject(tenant, 'user', actorId) },
            },
          },
        ],
      });
    const edit = () =>
      envelopeWriteDecision({ id: documentId, type: 'DOCUMENT', team: { organisationId: tenantId } }, user.id, env);
    assert.equal(await edit(), 'DENIED');
    await change('OPERATION_TOUCH', tenantId, 'editor');
    assert.equal(await edit(), 'ALLOWED');
    await change('OPERATION_DELETE', tenantId, 'editor');
    assert.equal(await edit(), 'DENIED');
    await change('OPERATION_TOUCH', randomUUID());
    await check('PERMISSIONSHIP_NO_PERMISSION');
    await change('OPERATION_TOUCH');
    await check('PERMISSIONSHIP_HAS_PERMISSION', true, id, 200, path);
    await check('PERMISSIONSHIP_HAS_PERMISSION', true);
    await check('EXPLICIT_DENY', false, await create({ effect: 'DENY' }));
    await check('MFA_REQUIRED', false, await create({ conditions: { requireMfa: true } }));
    await check('IP_DENIED', false, await create({ conditions: { ipAllowlist: ['192.0.2.0/24'] } }));
    await check('UNBOUND_RESOURCE', false, await create({ objectId: randomUUID() }));
    await check('UNBOUND_SUBJECT', false, await create({ subjectId: randomUUID() }));
    env.DOCUMENSO_SPICEDB_TOKEN = randomBytes(48).toString('hex');
    await check('PROVIDER_UNAVAILABLE', false, id, 503);
    env.DOCUMENSO_SPICEDB_TOKEN = key;
    await change('OPERATION_DELETE');
    await check('PERMISSIONSHIP_NO_PERMISSION');
    await change('OPERATION_TOUCH');
    await prisma.organisationGroup.update({ where: { id: groupId }, data: { organisationRole: 'MEMBER' } });
    await check('UNBOUND_RESOURCE');
    console.log('Verified SpiceDB allow, denial, tenant isolation, provider failure, revocation and demotion');
  } finally {
    await prisma.documensoReliabilityIncidentsF09.deleteMany({ where });
    await prisma.documensoProdUsageLedger.deleteMany({ where });
    await prisma.$executeRaw`DELETE FROM documenso_prod_tenant_limits WHERE tenant_id=${tenantId}`;
    await cleanup();
  }
};
run()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
