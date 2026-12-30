import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { createLiveDocumensoAuthGuard } from '../../../apps/remix/server/api/prod-auth-guard';
import { createLiveF04Route } from '../../../apps/remix/server/api/prod-batch-1/f04-mount';
import { signProdBearerToken } from '../../prod-foundation/prod_auth_guard';
import { seedStudioAdmin, seedStudioEnvelope } from '../../prod-foundation/studio-fixtures';
import { postgresTenantPolicy, protectProductionMutations } from '../../prod-foundation/tenant-policy';
import { deliverCompletion, verifyCompletion } from '../f04_webhook';

it('commits one signed callback only after completion, with durable retry and tenant isolation', async () => {
  const tenantId = randomUUID();
  const admin = await seedStudioAdmin(tenantId);
  const key = randomBytes(48).toString('hex');
  const deliveries: string[] = [];
  const persisted = new Set<string>();
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
    }
    const sig = String(req.headers['x-r33-signature']);
    const ts = String(req.headers['x-r33-timestamp']);
    if (
      !verifyCompletion(body, ts, sig, key) ||
      verifyCompletion(body + ' ', ts, sig, key) ||
      verifyCompletion(body, ts, sig, key, Number(ts) + 300001) ||
      JSON.parse(body).id !== req.headers['idempotency-key']
    ) {
      res.writeHead(400).end();
      return;
    }
    deliveries.push(body);
    persisted.add(JSON.parse(body).id);
    // The receiver committed the first message but the acknowledgement was lost.
    res.writeHead(deliveries.length === 1 ? 503 : 204).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const where = { tenant_id: tenantId };
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('No test listener');
    }
    const { documentId } = await seedStudioEnvelope(tenantId, admin.user.id, 'R33-F04');
    const secret = randomBytes(48).toString('hex');
    const env = {
      CI: 'true',
      DOCUMENSO_PROD_FEATURES: 'R33-F04',
      DOCUMENSO_PROD_TENANTS_R33_F04: tenantId,
      DOCUMENSO_PROD_SIGNING_SECRET: secret,
      DOCUMENSO_EMBED_SIGNING_KEY: generateKeyPairSync('ed25519')
        .privateKey.export({ type: 'pkcs8', format: 'pem' })
        .toString(),
      DOCUMENSO_EMBED_CALLBACK_URL: 'http://127.0.0.1:' + address.port + '/callback',
      DOCUMENSO_EMBED_CALLBACK_SECRET: key,
      DOCUMENSO_EMBED_CALLBACK_TENANT: tenantId,
    };
    const app = new Hono();
    app.use(
      '/api/v2/documenso/*',
      protectProductionMutations(createLiveDocumensoAuthGuard(env), postgresTenantPolicy(prisma)),
    );
    app.route('/api/v2', createLiveF04Route(env));
    const token = signProdBearerToken(
      {
        tenantId,
        actorId: String(admin.user.id),
        email: admin.user.email,
        roles: ['admin'],
        exp: Math.floor(Date.now() / 1000) + 120,
      },
      secret,
    );
    const headers = { 'x-tenant-id': tenantId, authorization: 'Bearer ' + token, 'content-type': 'application/json' };
    const path = '/api/v2/documenso/embedded-sdk';
    const start = await app.request(path, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': randomUUID() },
      body: JSON.stringify({
        documentId,
        signerEmail: 'embedded-signer@acme.example',
        allowedOrigins: ['https://app.acme.example'],
      }),
    });
    expect(start.status).toBe(201);
    const { record } = await start.json();
    const activate = await app.request(path + '/' + record.id, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ expectedVersion: 1, status: 'ACTIVE' }),
    });
    expect(activate.status).toBe(200);
    expect(await deliverCompletion(env)).toBe('IDLE');
    const complete = (rollback: boolean, invalid?: 'expired' | 'revoked') =>
      prisma.$transaction(async (tx) => {
        if (invalid === 'revoked') {
          await tx.documensoCoreF04StateF04.update({
            where: {
              id: record.id,
              tenant_id: tenantId,
            },
            data: {
              status: 'REVOKED',
            },
          });
        } else if (invalid === 'expired') {
          await tx.$executeRaw`UPDATE documenso_core_f04_state_f04 SET
            payload_json=jsonb_set(payload_json,'{tokenExpiresAt}','0'::jsonb)
            WHERE id=${record.id} AND tenant_id=${tenantId}`;
        }
        await tx.envelope.update({
          where: {
            id: documentId,
          },
          data: {
            status: 'COMPLETED',
            completedAt: new Date(),
          },
        });
        await tx.recipient.updateMany({
          where: { envelopeId: documentId },
          data: { signingStatus: 'SIGNED', signedAt: new Date() },
        });
        if (rollback) {
          // Force the deferred trigger to run before rolling back the fixture.
          await tx.$executeRaw`SET CONSTRAINTS f04_envelope_completed IMMEDIATE`;
          expect(await tx.documensoF04Completion.count({ where })).toBe(invalid ? 0 : 1);
          throw new Error('Rollback fixture');
        }
      });
    for (const invalid of ['expired', 'revoked', undefined] as const) {
      await expect(complete(true, invalid)).rejects.toThrow('Rollback fixture');
    }
    expect(await deliverCompletion(env)).toBe('IDLE');
    await complete(false);
    const other = randomUUID();
    expect(
      await deliverCompletion({
        ...env,
        DOCUMENSO_EMBED_CALLBACK_TENANT: other,
        DOCUMENSO_PROD_TENANTS_R33_F04: other,
      }),
    ).toBe('IDLE');
    await expect(deliverCompletion({ ...env, CI: 'false' })).rejects.toThrow();
    await expect(deliverCompletion({ ...env, DOCUMENSO_EMBED_CALLBACK_SECRET: secret })).rejects.toThrow();
    expect(await deliverCompletion(env)).toBe('RETRY');
    expect(await deliverCompletion(env)).toBe('IDLE');
    await prisma.$executeRaw`UPDATE documenso_f04_completion SET due_at=now() WHERE tenant_id=${tenantId}`;
    const outcomes = await Promise.all([deliverCompletion(env), deliverCompletion(env)]);
    expect(outcomes.sort()).toEqual(['DELIVERED', 'IDLE']);
    expect(await deliverCompletion(env)).toBe('IDLE');
    expect(deliveries).toHaveLength(2);
    expect(deliveries[0]).toEqual(deliveries[1]);
    expect(persisted.size).toBe(1);
    expect(JSON.parse(deliveries[0])).toMatchObject({
      subject: record.id,
      data: { tenantId, documentId, status: 'COMPLETED' },
    });
    expect(deliveries[0]).not.toContain('@acme.example');
    expect(deliveries[0]).not.toContain(token);
    expect(await prisma.documensoProdUsageLedger.count({ where })).toBe(1);
  } finally {
    server.close();
    await prisma.$executeRaw`DELETE FROM documenso_f04_completion WHERE tenant_id=${tenantId}`;
    await prisma.documensoCoreF04StateF04.deleteMany({ where });
    await prisma.documensoProdUsageLedger.deleteMany({ where });
    await prisma.$executeRaw`DELETE FROM documenso_prod_tenant_limits WHERE tenant_id=${tenantId}`;
    await admin.cleanup();
  }
}, 20000);
