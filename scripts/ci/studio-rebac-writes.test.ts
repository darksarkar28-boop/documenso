import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { deleteDocument } from '@documenso/lib/server-only/document/delete-document';
import { updateEnvelope } from '@documenso/lib/server-only/envelope/update-envelope';
import { deleteTemplate } from '@documenso/lib/server-only/template/delete-template';
import { prisma } from '@documenso/prisma';
import { seedDraftDocument } from '@documenso/prisma/seed/documents';
import { seedBlankTemplate } from '@documenso/prisma/seed/templates';
import { seedUser, unseedUser } from '@documenso/prisma/seed/users';
import { expect, it, vi } from 'vitest';
import { spiceObject } from '../../core/prod-batch-2/f09_spicedb';

it('requires a fresh tenant-bound editor decision on each real document update', async () => {
  const url = new URL(process.env.NEXT_PRIVATE_DATABASE_URL ?? '');
  if (!['localhost', '127.0.0.1'].includes(url.hostname)) {
    throw new Error('Local test database required');
  }
  const { organisation, team, user } = await seedUser({ isAdmin: true });
  const token = randomBytes(48).toString('hex');
  let mode = 'allow';
  const checks: unknown[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const part of req) {
      body += part;
    }
    if (req.url !== '/v1/permissions/check' || req.headers.authorization !== 'Bearer ' + token) {
      res.writeHead(401).end();
      return;
    }
    checks.push(JSON.parse(body));
    if (mode === 'down') {
      res.writeHead(503, { 'Retry-After': '30' }).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (mode === 'oversized') {
      res.end(' '.repeat(65537));
      return;
    }
    res.end(
      JSON.stringify({
        permissionship:
          mode === 'deny'
            ? 'PERMISSIONSHIP_NO_PERMISSION'
            : mode === 'conditional'
              ? 'PERMISSIONSHIP_CONDITIONAL_PERMISSION'
              : 'PERMISSIONSHIP_HAS_PERMISSION',
        checkedAt: { token: mode === 'stale' ? '' : 'revision-' + checks.length },
      }),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Missing port');
    }
    vi.stubEnv('DOCUMENSO_PROD_FEATURES', 'R33-F09');
    vi.stubEnv('DOCUMENSO_PROD_TENANTS_R33_F09', organisation.id);
    vi.stubEnv('DOCUMENSO_SPICEDB_TOKEN', token);
    vi.stubEnv('DOCUMENSO_SPICEDB_ORIGIN', 'http://127.0.0.1:' + address.port);
    const doc = await seedDraftDocument(user, team.id, []);
    const edit = (title: string) =>
      updateEnvelope({
        id: { type: 'envelopeId', id: doc.id },
        userId: user.id,
        teamId: team.id,
        data: { title },
        requestMetadata: { requestMetadata: {}, auth: 'session', source: 'app' },
      });
    expect((await edit('Allowed')).title).toBe('Allowed');
    expect(checks).toEqual([
      {
        consistency: { fullyConsistent: true },
        permission: 'editor',
        resource: spiceObject(organisation.id, 'envelope', doc.id),
        subject: { object: spiceObject(organisation.id, 'user', String(user.id)) },
      },
    ]);
    const before = await prisma.documentAuditLog.count({ where: { envelopeId: doc.id } });
    for (const reason of ['deny', 'down', 'conditional', 'oversized', 'stale']) {
      mode = reason;
      await expect(edit(reason)).rejects.toMatchObject({
        code: ['deny', 'conditional'].includes(reason) ? 'FORBIDDEN' : 'RETRY_EXCEPTION',
      });
      expect((await prisma.envelope.findUniqueOrThrow({ where: { id: doc.id } })).title).toBe('Allowed');
      expect(await prisma.documentAuditLog.count({ where: { envelopeId: doc.id } })).toBe(before);
    }
    expect(checks).toHaveLength(6);
    vi.stubEnv('DOCUMENSO_SPICEDB_TOKEN', '');
    await expect(edit('missing token')).rejects.toMatchObject({ code: 'RETRY_EXCEPTION' });
    vi.stubEnv('DOCUMENSO_PROD_TENANTS_R33_F09', 'another-tenant');
    expect((await edit('Standalone')).title).toBe('Standalone');
    expect(checks).toHaveLength(6);
    vi.stubEnv('DOCUMENSO_SPICEDB_TOKEN', token);
    vi.stubEnv('DOCUMENSO_PROD_TENANTS_R33_F09', organisation.id);
    const template = await seedBlankTemplate(user, team.id);
    const removeDocument = () =>
      deleteDocument({
        id: { type: 'envelopeId', id: doc.id },
        userId: user.id,
        teamId: team.id,
        requestMetadata: { requestMetadata: {}, auth: 'session', source: 'app' },
      });
    const removeTemplate = () =>
      deleteTemplate({
        id: { type: 'envelopeId', id: template.id },
        userId: user.id,
        teamId: team.id,
      });
    const ids = [doc.id, template.id];
    const count = () =>
      prisma.envelope.count({
        where: {
          id: {
            in: ids,
          },
          deletedAt: null,
        },
      });
    const auditCount = () =>
      prisma.documentAuditLog.count({
        where: {
          envelopeId: doc.id,
        },
      });
    const unchanged = await auditCount();
    for (const reason of ['deny', 'conditional', 'down', 'stale']) {
      mode = reason;
      const code = ['deny', 'conditional'].includes(reason) ? 'FORBIDDEN' : 'RETRY_EXCEPTION';
      await expect(removeDocument()).rejects.toMatchObject({ code });
      await expect(removeTemplate()).rejects.toMatchObject({ code });
      expect(await count()).toBe(2);
      expect(await auditCount()).toBe(unchanged);
    }
    const decision = (type: string, id: string) => ({
      consistency: { fullyConsistent: true },
      permission: 'editor',
      resource: spiceObject(organisation.id, type, id),
      subject: { object: spiceObject(organisation.id, 'user', String(user.id)) },
    });
    expect(checks.slice(6)).toEqual(
      Array.from({ length: 4 }, () => [decision('envelope', doc.id), decision('template', template.id)]).flat(),
    );
    mode = 'allow';
    await removeDocument();
    await removeTemplate();
    expect(await count()).toBe(0);
    expect(checks.slice(-2)).toEqual([decision('envelope', doc.id), decision('template', template.id)]);
    await prisma.documentMeta.delete({
      where: {
        id: template.documentMetaId,
      },
    });
    await prisma.documentData.delete({
      where: {
        id: template.envelopeItems[0].documentDataId,
      },
    });
    await prisma.documentMeta.delete({ where: { id: doc.documentMetaId } });
    await prisma.documentData.delete({ where: { id: doc.envelopeItems[0].documentDataId } });
  } finally {
    vi.unstubAllEnvs();
    server.close();
    await unseedUser(user.id);
  }
}, 30000);
