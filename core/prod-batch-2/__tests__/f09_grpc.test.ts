import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http2';
import { expect, it } from 'vitest';
import {
  checkSpicePermission,
  createSpiceReader,
  envelopeWriteDecision,
  spiceObject,
} from '../../../auth/rebac/r22_authzed_rebac_tenant_isolation_adapter';

it('requires a successful unary OWN-19 decision and never reuses a read to authorize a write', async () => {
  const token = randomBytes(32).toString('hex');
  const secret = randomBytes(48).toString('hex');
  const server = createServer();
  const calls: unknown[] = [];
  let mode = 'allow';
  const probes: boolean[] = [];
  server.on('stream', async (stream, headers) => {
    if (headers[':path'] === '/healthz' && headers[':method'] === 'GET') {
      probes.push(Boolean(headers.authorization));
      stream.respond({ ':status': mode === 'unavailable' ? 503 : 204 });
      stream.end();
      return;
    }
    if (
      headers[':path'] !== '/contracts.auth.rebac.grpc.v1.PermissionsService/CheckPermission' ||
      headers['content-type'] !== 'application/grpc+json' ||
      headers.authorization !== 'Bearer ' + token
    ) {
      stream.respond({ ':status': 403 });
      stream.end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk));
    }
    const request = Buffer.concat(chunks);
    if (request.length <= 5 || request[0] !== 0 || request.readUInt32BE(1) !== request.length - 5) {
      stream.close();
      return;
    }
    calls.push(JSON.parse(request.subarray(5).toString()));
    if (['unavailable', 'empty-success', 'exhausted'].includes(mode)) {
      stream.respond(
        {
          ':status': 200,
          'content-type': 'application/grpc+json',
          'grpc-status': mode === 'empty-success' ? '0' : mode === 'exhausted' ? '8' : '14',
        },
        { endStream: true },
      );
      return;
    }
    const status = mode === 'rejected' ? '7' : mode === 'retry' ? '14' : '0';
    if (mode === 'retry') {
      mode = 'allow';
    }
    const bytes = Buffer.from(
      JSON.stringify({
        permissionship: mode === 'deny' ? 'PERMISSIONSHIP_NO_PERMISSION' : 'PERMISSIONSHIP_HAS_PERMISSION',
        checkedAt: { token: 'revision1', ...(mode === 'mixed-token' ? { stale: true } : {}) },
        ...(mode === 'contradiction' ? { allowed: false } : {}),
      }),
    );
    const frame = Buffer.alloc(5);
    frame.writeUInt32BE(bytes.length, 1);
    const message = Buffer.concat([frame, bytes]);
    stream.respond(
      { ':status': 200, 'content-type': 'application/grpc+json' },
      { waitForTrailers: mode !== 'missing' },
    );
    stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': status }));
    stream.end(mode === 'duplicate' ? Buffer.concat([message, message]) : message);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected loopback endpoint');
    }
    const env = {
      DOCUMENSO_SPICEDB_ORIGIN: 'http://127.0.0.1:' + address.port,
      DOCUMENSO_SPICEDB_TOKEN: token,
      DOCUMENSO_SPICEDB_TRANSPORT: 'grpc-json',
    };
    const check = {
      tenantId: 'north',
      namespace: 'envelope',
      objectId: 'a',
      subjectType: 'user',
      subjectId: '3',
      relation: 'viewer',
    };
    const read = createSpiceReader();
    expect(await read(check, env, secret, 'v1', 'revision0')).toMatchObject({
      status: 200,
      body: { allowed: true, checkedAt: 'revision1' },
    });
    expect(calls).toEqual([
      {
        consistency: { atLeastAsFresh: { token: 'revision0' } },
        resource: spiceObject('north', 'envelope', 'a'),
        subject: { object: spiceObject('north', 'user', '3') },
        permission: 'viewer',
      },
    ]);
    expect((await read(check, env, secret, 'v1', 'revision1')).body.allowed).toBe(true);
    expect(calls.length).toBe(1);
    expect(
      (await read(check, { ...env, DOCUMENSO_SPICEDB_TRANSPORT: 'unknown' }, secret, 'v1', 'revision1')).status,
    ).toBe(503);
    const write = () => checkSpicePermission({ ...check, relation: 'editor' }, env, secret, 'revision1');
    mode = 'deny';
    expect(await write()).toMatchObject({ status: 200, body: { allowed: false } });
    expect(calls.at(-1)).toMatchObject({ consistency: { fullyConsistent: true }, permission: 'editor' });
    for (mode of ['missing', 'duplicate', 'rejected']) {
      expect(await write()).toMatchObject({ status: 503, body: { allowed: false } });
    }
    mode = 'retry';
    expect((await write()).body.allowed).toBe(true);
    expect(calls.length).toBe(7);
    let now = 100;
    const editor = () => checkSpicePermission({ ...check, relation: 'editor' }, env, secret, undefined, () => now);
    mode = 'empty-success';
    expect((await editor()).body.allowed).toBe(false);
    expect(calls).toHaveLength(8);
    for (mode of ['exhausted', 'unavailable', 'unavailable', 'unavailable', 'unavailable']) {
      expect(await editor()).toMatchObject({ status: 503, body: { allowed: false } });
    }
    expect(calls).toHaveLength(28);
    expect((await editor()).status).toBe(503);
    expect(calls).toHaveLength(28);
    now += 15000;
    expect((await editor()).status).toBe(503);
    expect(probes).toEqual([false]);
    mode = 'deny';
    now += 15000;
    const [fresh, concurrent] = await Promise.all([editor(), editor()]);
    expect(concurrent.status).toBe(503);
    expect(fresh).toMatchObject({ status: 200, body: { allowed: false } });
    expect(calls).toHaveLength(29);
    expect(probes).toEqual([false, false]);
    const live = {
      ...env,
      DOCUMENSO_PROD_FEATURES: 'R33-F09',
      DOCUMENSO_PROD_TENANTS_R33_F09: 'west',
      DOCUMENSO_PROD_SIGNING_SECRET: secret,
    };
    const document = { id: 'doc', type: 'DOCUMENT', team: { organisationId: 'west' } };
    expect(await envelopeWriteDecision(document, 3, {})).toBe('LOCAL');
    for (const id of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(await envelopeWriteDecision(document, id, live)).toBe('DENIED');
    }
    expect(await envelopeWriteDecision({ ...document, type: 'UNKNOWN' }, 3, live)).toBe('DENIED');
    expect(await envelopeWriteDecision(document, 3, { ...live, NEXTAUTH_SECRET: token })).toBe('UNAVAILABLE');
    expect(calls).toHaveLength(29);
    for (mode of ['contradiction', 'mixed-token']) {
      expect(await envelopeWriteDecision(document, 3, live)).toBe('UNAVAILABLE');
    }
    mode = 'allow';
    expect(await envelopeWriteDecision(document, 3, live)).toBe('ALLOWED');
    expect(calls.at(-1)).toMatchObject({
      resource: spiceObject('west', 'envelope', 'doc'),
      subject: { object: spiceObject('west', 'user', '3') },
      permission: 'editor',
      consistency: { fullyConsistent: true },
    });
    mode = 'deny';
    expect(await envelopeWriteDecision({ ...document, type: 'TEMPLATE' }, 3, live)).toBe('DENIED');
    expect(calls.at(-1)).toMatchObject({ resource: spiceObject('west', 'template', 'doc') });
    expect(calls).toHaveLength(33);
  } finally {
    server.close();
  }
});
