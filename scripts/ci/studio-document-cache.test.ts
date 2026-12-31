import { appendFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { env as processEnvironment } from 'node:process';
import { unsafeGetEntireEnvelope } from '@documenso/lib/server-only/admin/get-entire-document';
import { prisma } from '@documenso/prisma';
import { seedDraftDocument } from '@documenso/prisma/seed/documents';
import { seedUser, unseedUser } from '@documenso/prisma/seed/users';
import { expect, it, vi } from 'vitest';
import {
  getAdminDocument,
  loadAdminDocument,
} from '../../core/perf/edge_caching_streaming_latency_optimization_adapter';

it('checks admin access and every displayed document relation before reusing the private view', async () => {
  const url = new URL(process.env.NEXT_PRIVATE_DATABASE_URL ?? '');
  if (!['127.0.0.1', 'localhost'].includes(url.hostname)) {
    throw new Error('Use disposable PostgreSQL');
  }
  const { user, team, organisation } = await seedUser({ isAdmin: true });
  try {
    const doc = await seedDraftDocument(
      user,
      team.id,
      Array.from({ length: 8 }, (_, i) => 'recipient' + i + '@example.org'),
    );
    const env = { DOCUMENSO_PROD_FEATURES: 'R33-F21', DOCUMENSO_PROD_TENANTS_R33_F21: organisation.id };
    const read = () => getAdminDocument(doc.id, user.id, env);
    const legacy = () => unsafeGetEntireEnvelope({ id: { type: 'envelopeId', id: doc.id }, type: 'DOCUMENT' });
    const deferred = await loadAdminDocument(doc.id, user.id, env);
    expect(deferred.envelope).toBeInstanceOf(Promise);
    const direct = await loadAdminDocument(doc.id, user.id, {});
    expect(direct.envelope).not.toBeInstanceOf(Promise);
    const first = await deferred.envelope;
    expect(first).toEqual(direct.envelope);
    const warm = await loadAdminDocument(doc.id, user.id, env);
    expect(warm.envelope).not.toBeInstanceOf(Promise);
    expect(warm.envelope).toEqual(first);
    expect(warm.envelope).not.toBe(first);
    expect(first).toEqual(await getAdminDocument(doc.id, user.id, {}));
    expect(first.recipients).toHaveLength(8);
    expect(first.recipients[0]).not.toHaveProperty('token');
    expect(first).not.toHaveProperty('documentMeta');
    expect(first).not.toHaveProperty('authOptions');
    first.recipients[0].name = 'caller edit';
    first.createdAt.setTime(0);
    const fresh = await read();
    expect(fresh.recipients[0].name).not.toBe('caller edit');
    expect(fresh.createdAt).toEqual(doc.createdAt);

    const recipient = fresh.recipients[0];
    const field = recipient.fields[0];
    await prisma.recipient.update({ where: { id: recipient.id }, data: { name: 'Changed' } });
    const changed = await loadAdminDocument(doc.id, user.id, env);
    expect(changed.envelope).toBeInstanceOf(Promise);
    expect((await changed.envelope).recipients[0].name).toBe('Changed');
    expect((await read()).recipients[0].name).toBe('Changed');
    await prisma.field.update({ where: { id: field.id }, data: { customText: 'Signed text' } });
    expect((await read()).recipients[0].fields[0].customText).toBe('Signed text');
    const signature = await prisma.signature.create({
      data: { fieldId: field.id, recipientId: recipient.id, typedSignature: 'Signer' },
    });
    expect((await read()).recipients[0].fields[0].signature?.typedSignature).toBe('Signer');
    // The two signature foreign keys can individually be valid but disagree.
    await prisma.signature.update({
      where: { id: signature.id },
      data: { recipientId: fresh.recipients[1].id },
    });
    await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(getAdminDocument(doc.id, user.id, {})).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await prisma.signature.delete({ where: { id: signature.id } });
    expect((await read()).recipients[0].fields[0].signature).toBeNull();

    const old = await legacy();
    const view = await read();
    old.recipients.sort((a, b) => a.id - b.id);
    for (const row of old.recipients) {
      row.fields.sort((a, b) => a.id - b.id);
    }
    expect(old).toMatchObject(view);
    const samples = [[], []] as number[][];
    const operations = [legacy, read];
    // Balance warmup and transient database load across both arms.
    for (let round = 0; round < 64; round++) {
      for (const arm of round % 2 ? [0, 1] : [1, 0]) {
        await Promise.all(
          Array.from({ length: 8 }, async () => {
            const then = performance.now();
            const result = await operations[arm]();
            samples[arm].push(performance.now() - then);
            expect(result.id).toBe(doc.id);
            expect(result.recipients).toHaveLength(8);
          }),
        );
      }
    }
    const [before, after] = samples.map((values) => values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]);
    const saved = 100 * (1 - after / before);
    const summary =
      'Admin document loader P95 for 512 reads per mode, 8 recipients, concurrency 8. Original ' +
      before.toFixed(2) +
      ' ms, private view ' +
      after.toFixed(2) +
      ' ms, reduction ' +
      saved.toFixed(1) +
      '%.';
    console.log(summary);
    if (processEnvironment.GITHUB_STEP_SUMMARY) {
      appendFileSync(processEnvironment.GITHUB_STEP_SUMMARY, summary + '\n');
    }
    expect(saved).toBeGreaterThanOrEqual(40);
    await prisma.envelope.update({ where: { id: doc.id }, data: { title: 'Revised', deletedAt: new Date() } });
    const trashed = await read();
    expect(trashed.title).toBe('Revised');
    expect(trashed.deletedAt).toBeInstanceOf(Date);
    await prisma.user.update({ where: { id: user.id }, data: { roles: ['USER'] } });
    // Simulate a successful first revision read already in transit when
    // the admin was demoted. Projection and revalidation use real PostgreSQL.
    const snapshots = vi.spyOn(prisma, '$queryRaw');
    const stale = [{ id: doc.id, teamId: team.id, organisationId: organisation.id, revision: 'before-demotion' }];
    try {
      snapshots.mockResolvedValueOnce(stale);
      const pending = await loadAdminDocument(doc.id, user.id, env);
      await expect(pending.envelope).rejects.toMatchObject({ code: 'NOT_FOUND' });
      snapshots.mockResolvedValueOnce(stale);
      await expect(loadAdminDocument(doc.id, user.id, {})).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(snapshots).toHaveBeenCalledTimes(4);
    } finally {
      snapshots.mockRestore();
    }
    await expect(loadAdminDocument(doc.id, user.id, env)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await prisma.user.update({ where: { id: user.id }, data: { roles: ['ADMIN', 'USER'], disabled: true } });
    await expect(loadAdminDocument(doc.id, user.id, env)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await prisma.user.update({ where: { id: user.id }, data: { disabled: false } });
    await prisma.envelope.delete({ where: { id: doc.id } });
    await expect(loadAdminDocument(doc.id, user.id, env)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await prisma.documentMeta.delete({ where: { id: doc.documentMetaId } });
    await prisma.documentData.delete({ where: { id: doc.envelopeItems[0].documentDataId } });
  } finally {
    await unseedUser(user.id);
  }
}, 60000);
