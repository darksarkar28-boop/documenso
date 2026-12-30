import { randomBytes, randomUUID } from 'node:crypto';
import { prisma } from '@documenso/prisma';
import type { Field } from '@prisma/client';
import { Hono } from 'hono';
import { expect } from 'vitest';
import { createLiveDocumensoAuthGuard } from '../../../apps/remix/server/api/prod-auth-guard';
import { createLiveF06Route } from '../../../apps/remix/server/api/prod-batch-2/f06-mount';
import { signProdBearerToken } from '../../prod-foundation/prod_auth_guard';
import { seedStudioAdmin, seedStudioEnvelope } from '../../prod-foundation/studio-fixtures';
import { postgresTenantPolicy, protectProductionMutations } from '../../prod-foundation/tenant-policy';

type QueryFixture = {
  route: Hono;
  filters: Record<string, string>;
  headers: Record<string, string>;
  recordId: string;
};

export async function checkLockedDraft(
  verify?: (fields: Field[]) => Promise<void>,
  verifyQueries?: (fixture: QueryFixture) => Promise<void>,
  policy?: { url: string; token: string },
) {
  const tenant = randomUUID();
  const admin = await seedStudioAdmin(tenant);
  const secret = randomBytes(48).toString('hex');
  const env = {
    DOCUMENSO_F06_POLICY_URL: policy?.url,
    DOCUMENSO_F06_POLICY_TOKEN: policy?.token,
    DOCUMENSO_PROD_SIGNING_SECRET: secret,
    DOCUMENSO_PROD_FEATURES: 'R33-F06',
    DOCUMENSO_PROD_TENANTS_R33_F06: tenant,
  };
  const app = new Hono();
  app.use(
    '/api/v2/documenso/*',
    protectProductionMutations(createLiveDocumensoAuthGuard(env), postgresTenantPolicy(prisma)),
  );
  const route = createLiveF06Route(env);
  app.route('/api/v2', route);
  const token = signProdBearerToken(
    {
      tenantId: tenant,
      roles: ['admin'],
      actorId: String(admin.user.id),
      email: admin.user.email,
      exp: Math.floor(Date.now() / 1000) + 300,
    },
    secret,
  );
  const headers = { 'content-type': 'application/json', 'x-tenant-id': tenant, authorization: 'Bearer ' + token };
  const id = randomUUID();
  const path = '/api/v2/documenso/dynamic-fields';
  try {
    const binding = await seedStudioEnvelope(tenant, admin.user.id, 'R33-F06');
    const envelopeId = binding.documentId;
    const recipient = await prisma.recipient.create({
      data: { email: 'number@example.org', name: 'Test', role: 'SIGNER', token: randomUUID(), envelopeId },
    });
    const item = await prisma.envelopeItem.create({
      data: {
        id: randomUUID(),
        title: 'Draft',
        order: 1,
        envelope: { connect: { id: envelopeId } },
        documentData: { create: { id, type: 'BYTES_64', data: '', initialData: '' } },
      },
    });
    const field = (externalId: string, readOnly: boolean) =>
      prisma.field.create({
        data: {
          type: 'NUMBER',
          externalId,
          customText: '',
          inserted: false,
          fieldMeta: { type: 'number', readOnly },
          recipientId: recipient.id,
          envelopeItemId: item.id,
          envelopeId,
          page: externalId === 'sum' ? 1 : 2,
          positionX: 10,
          positionY: 20,
          width: 35,
          height: 10,
        },
      });
    const first = await field('sum', true);
    const second = await field('total', false);
    const create = await app.request(path, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': randomUUID() },
      body: JSON.stringify({
        ...binding,
        fieldValues: { x: 5, y: 7 },
        calculatedFields: [
          { key: 'sum', operation: 'SUM', operands: ['x', 'y'] },
          { key: 'total', operation: 'MULTIPLY', operands: ['sum', 'x'] },
        ],
      }),
    });
    expect(create.status).toBe(201);
    const record = (await create.json()).record;
    const filters = new URLSearchParams({ documentId: binding.documentId, templateId: String(binding.templateId) });
    const query = path + '/query?' + filters;
    const page = await app.request(query, { headers });
    expect(page.status).toBe(200);
    expect(await page.json()).toMatchObject({
      items: [{ id: record.id, fields: expect.arrayContaining([expect.objectContaining({ key: 'sum', value: 12 })]) }],
      next: null,
    });
    expect((await app.request(query + '&after=invalid', { headers })).status).toBe(400);
    expect((await app.request(query + '&limit=500', { headers })).status).toBe(400);
    expect((await app.request(query.replace(binding.documentId, 'other'), { headers })).status).toBe(404);
    const gql = `{plans(documentId:"${binding.documentId}",templateId:"${binding.templateId}"){items{id fields{key value}}}}`;
    const projection = await app.request(path + '/graphql?query=' + encodeURIComponent(gql), { headers });
    expect(await projection.json()).toMatchObject({ data: { plans: { items: [{ id: record.id }] } } });
    const apply = (expectedVersion: number, extra = {}) =>
      app.request(path + '/' + record.id, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ expectedVersion, status: 'LOCKED', applyToDraft: true, ...extra }),
      });
    expect((await apply(1)).status).toBe(409);
    expect(await prisma.field.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({
      customText: '',
      inserted: false,
    });
    await prisma.field.update({ where: { id: second.id }, data: { fieldMeta: { type: 'number', readOnly: true } } });
    expect((await apply(1, { fieldValues: { x: 12 } })).status).toBe(409);
    expect((await apply(2)).status).toBe(409);
    expect((await apply(1)).status).toBe(200);
    for (const [row, value] of [
      [first, '12'],
      [second, '60'],
    ] as const) {
      expect(await prisma.field.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
        customText: value,
        inserted: true,
        fieldMeta: { value, readOnly: true },
      });
    }
    expect((await apply(2)).status).toBe(409);
    if (verify) {
      const fields = await prisma.field.findMany({
        where: { envelopeId, envelopeItemId: item.id },
        orderBy: { page: 'asc' },
      });
      expect(fields).toHaveLength(2);
      await verify(fields);
    }
    if (verifyQueries) {
      await verifyQueries({
        route,
        filters: Object.fromEntries(filters),
        headers,
        recordId: record.id,
      });
    }
  } finally {
    await prisma.documensoCoreF06StateF06.deleteMany({ where: { tenant_id: tenant } });
    await prisma.documensoProdUsageLedger.deleteMany({ where: { tenant_id: tenant } });
    await prisma.$executeRaw`DELETE FROM documenso_prod_tenant_limits WHERE tenant_id=${tenant}`;
    await admin.cleanup();
    await prisma.documentData.deleteMany({ where: { id } });
  }
}
