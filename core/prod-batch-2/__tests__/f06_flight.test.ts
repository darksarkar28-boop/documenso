import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { prisma } from '@documenso/prisma';
import {
  type Client,
  type ClientReadableStream,
  credentials,
  loadPackageDefinition,
  Metadata,
  ServerCredentials,
  status,
} from '@grpc/grpc-js';
import { loadSync } from '@grpc/proto-loader';
import { tableFromIPC } from 'apache-arrow';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import type { ProdPrincipal } from '../../prod-foundation/prod_auth_guard';
import { protoPath, startFormulaFlight } from '../f06_flight';
import { queryPolicy } from '../f06_query';
import { checkLockedDraft } from './locked-draft';

type Frame = { dataHeader: Buffer; dataBody: Buffer; appMetadata: Buffer };
type Api = new (
  host: string,
  cred: ReturnType<typeof credentials.createInsecure>,
) => Client & { doGet(req: { ticket: Buffer }, metadata: Metadata): ClientReadableStream<Frame> };
it('delivers a standard Arrow IPC stream over Flight DoGet and requires scoped credentials', async () => {
  const app = new Hono();
  app.get('/documenso/dynamic-fields/query', (c) =>
    c.req.header('x-tenant-id') === 'a' &&
    c.req.query('documentId') === 'doc' &&
    c.req.header('authorization') === 'Bearer fixture'
      ? c.json({
          items: [{ id: 'plan', version: 3, status: 'LOCKED', fields: [{ key: 'total', value: 60, score: 1 }] }],
          next: 'cursor',
        })
      : c.json({}, 403),
  );
  const { server, port } = await startFormulaFlight(app, ServerCredentials.createInsecure(), 0);
  const ns = loadPackageDefinition(loadSync(protoPath)) as unknown as {
    arrow: { flight: { protocol: { FlightService: Api } } };
  };
  const client = new ns.arrow.flight.protocol.FlightService('127.0.0.1:' + port, credentials.createInsecure());
  const read = async (meta: Metadata) => {
    const parts: Buffer[] = [];
    const stream = client.doGet({ ticket: Buffer.from(JSON.stringify({ documentId: 'doc' })) }, meta);
    for await (const item of stream) {
      const frame = item as Frame;
      expect(JSON.parse(frame.appMetadata.toString()).next).toEqual('cursor');
      const prefix = Buffer.alloc(8);
      prefix.writeInt32LE(-1);
      prefix.writeInt32LE(frame.dataHeader.length, 4);
      parts.push(prefix, frame.dataHeader, frame.dataBody);
    }
    return tableFromIPC(Buffer.concat(parts));
  };
  try {
    const meta = new Metadata();
    await expect(read(meta)).rejects.toMatchObject({ code: 16 });
    meta.add('authorization', 'Bearer fixture');
    meta.add('x-tenant-id', 'a');
    const table = await read(meta);
    expect(table.getChild('id')?.get(0)).toBe('plan');
    expect(JSON.parse(table.getChild('fields')?.get(0))[0].value).toBe(60);
  } finally {
    client.close();
    server.forceShutdown();
  }
});
it('fails closed on mismatched policy context', async () => {
  const service = createServer(async (req, res) => {
    let b = '';
    for await (const part of req) {
      b += part;
    }
    const { actorId, tenantId, ids } = JSON.parse(b);
    if (tenantId === 'no-headers') {
      return;
    }
    if (tenantId === 'stalled') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{');
      return;
    }
    res.setHeader('Content-Type', tenantId === 'wrong-type' ? 'text/plain' : 'application/json');
    if (tenantId === 'oversize') {
      res.write(' '.repeat(16385));
    }
    res.end(JSON.stringify({ actorId, tenantId: tenantId === 'b' ? 'foreign' : tenantId, ids, bitmap: 1 }));
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  try {
    const addr = service.address();
    if (!addr || typeof addr === 'string') {
      throw Error();
    }
    const provider = queryPolicy({
      DOCUMENSO_F06_POLICY_URL: 'http://127.0.0.1:' + addr.port,
      DOCUMENSO_F06_POLICY_TOKEN: randomBytes(32).toString('hex'),
    });
    const principal = { tenantId: 'a', actorId: '2' } as ProdPrincipal;
    expect(await provider?.bitmap(principal, ['d', 't'])).toBe(1);
    await expect(provider?.bitmap({ ...principal, tenantId: 'b' }, ['d', 't'])).rejects.toThrow();
    for (const tenantId of ['oversize', 'wrong-type']) {
      await expect(provider?.bitmap({ ...principal, tenantId }, ['d', 't'])).rejects.toThrow();
    }
    for (const tenantId of ['no-headers', 'stalled']) {
      const started = performance.now();
      await expect(provider?.bitmap({ ...principal, tenantId }, ['d', 't'])).rejects.toThrow();
      expect(performance.now() - started).toBeLessThan(500);
    }
  } finally {
    service.closeAllConnections();
    service.close();
  }
});

it('serves the same locked fields over REST, GraphQL and Flight and rejects malformed visibility', async () => {
  await checkLockedDraft(undefined, async ({ route, filters, headers, recordId }) => {
    const { server, port } = await startFormulaFlight(route, ServerCredentials.createInsecure(), 0);
    const ns = loadPackageDefinition(loadSync(protoPath)) as unknown as {
      arrow: { flight: { protocol: { FlightService: Api } } };
    };
    const client = new ns.arrow.flight.protocol.FlightService(`127.0.0.1:${port}`, credentials.createInsecure());
    const meta = new Metadata();
    meta.add('authorization', headers.authorization);
    meta.add('x-tenant-id', headers['x-tenant-id']);
    const read = async (input: Record<string, string>, credentials = meta) => {
      const parts: Buffer[] = [];
      const stream = client.doGet({ ticket: Buffer.from(JSON.stringify(input)) }, credentials);
      for await (const item of stream) {
        const frame = item as Frame;
        expect(JSON.parse(frame.appMetadata.toString()).next).toBeNull();
        const prefix = Buffer.alloc(8);
        prefix.writeInt32LE(-1);
        prefix.writeInt32LE(frame.dataHeader.length, 4);
        parts.push(prefix, frame.dataHeader, frame.dataBody);
      }
      return tableFromIPC(Buffer.concat(parts));
    };
    const path = '/documenso/dynamic-fields';
    const rest = () => route.request(`${path}/query?${new URLSearchParams(filters)}`, { headers });
    const gql = `{plans(documentId:"${filters.documentId}",templateId:"${filters.templateId}"){items{id status version fields{key value score}} next}}`;
    const graph = () => route.request(`${path}/graphql?query=${encodeURIComponent(gql)}`, { headers });
    try {
      const [page, result, table] = await Promise.all([rest(), graph(), read(filters)]);
      const data = await page.json();
      expect(data.items).toHaveLength(1);
      expect(data.items[0]).toMatchObject({
        id: recordId,
        status: 'LOCKED',
        fields: [
          { key: 'sum', value: 12 },
          { key: 'total', value: 60 },
        ],
      });
      expect(await result.json()).toEqual({ data: { plans: data } });
      const parameters = new URLSearchParams(filters);
      for (const key of ['documentId', 'templateId', 'status', 'limit', 'after']) {
        for (const encoded of [key, '%' + key.charCodeAt(0).toString(16) + key.slice(1)]) {
          const query = new URLSearchParams(parameters);
          query.set(key, filters[key] ?? (key === 'limit' ? '1' : key === 'status' ? 'LOCKED' : 'invalid'));
          const ambiguous = await route.request(path + '/query?' + query + '&' + encoded + '=foreign', { headers });
          expect(ambiguous.status).toBe(400);
          expect(await ambiguous.json()).toEqual({ error: 'QUERY_UNAVAILABLE' });
        }
      }
      for (const malformed of ['{plans(', 'x'.repeat(4097), '{plans' + ' {id}'.repeat(181) + '}']) {
        const response = await route.request(path + '/graphql?query=' + encodeURIComponent(malformed), { headers });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: 'QUERY_UNAVAILABLE' });
      }
      for (const extra of ['query=bad', '%71uery=bad', 'documentId=foreign', 'tenantId=other']) {
        expect(
          (await route.request(path + '/graphql?query=' + encodeURIComponent(gql) + '&' + extra, { headers })).status,
        ).toBe(400);
      }
      for (const name of ['x-tenant-id', 'authorization']) {
        const duplicate = meta.clone();
        // The HTTP/2 client disallows duplicate authorization entries.
        // Exercise the joined wire value a proxy would actually forward.
        if (name === 'authorization') {
          duplicate.set(name, headers[name] + ', ' + headers[name]);
        } else {
          duplicate.add(name, headers[name]);
        }
        await expect(read(filters, duplicate)).rejects.toMatchObject({ code: status.UNAUTHENTICATED });
      }
      // Mutate both identifiers, independently, on the same signed session.
      for (const key of ['documentId', 'templateId']) {
        for (const suffix of ['-foreign', '.1', '_0', 'z']) {
          const scoped = { ...filters, [key]: filters[key] + suffix };
          const res = await route.request(path + '/query?' + new URLSearchParams(scoped), { headers });
          expect(res.status).toBe(404);
          expect(await res.json()).toEqual({ error: 'QUERY_UNAVAILABLE' });
          const otherQuery = gql.replace('"' + filters[key] + '"', '"' + scoped[key] + '"');
          const result = await route.request(path + '/graphql?query=' + encodeURIComponent(otherQuery), { headers });
          expect(result.status).toBe(404);
          expect(await result.json()).toEqual({ error: 'QUERY_UNAVAILABLE' });
          await expect(read(scoped)).rejects.toMatchObject({ code: status.PERMISSION_DENIED });
        }
      }
      for (const repeated of [
        'fields{key} copy:fields{value}',
        'fields{key repeated:key}',
        'fields{... on Field {key}}',
      ]) {
        const amplified = gql.replace('fields{key value score}', repeated);
        expect(
          (await route.request(`${path}/graphql?query=${encodeURIComponent(amplified)}`, { headers })).status,
        ).toBe(400);
      }
      expect(table.numRows).toBe(1);
      expect(table.getChild('id')?.get(0)).toBe(recordId);
      expect(JSON.parse(table.getChild('fields')?.get(0))).toEqual(data.items[0].fields);
      await expect(read({ ...filters, after: 'bad' })).rejects.toMatchObject({ code: status.INVALID_ARGUMENT });
      await expect(read({ ...filters, documentId: 'other' })).rejects.toMatchObject({ code: status.PERMISSION_DENIED });

      // Do not disclose a visible duplicate of a hidden field or let the last
      // of two conflicting scores silently win in the federation map.
      const visible = [{ key: 'sum', visible: true, value: 12 }];
      const rank = { fieldKey: 'sum', rrfScore: 0.02 };
      for (const [fields, ranks] of [
        [[...visible, { key: 'sum', visible: false, value: null }], []],
        [visible, [rank, { ...rank, rrfScore: 0.01 }]],
        [visible, [{ ...rank, rrfScore: -1 }]],
      ]) {
        await prisma.$executeRaw`UPDATE documenso_core_f06_state_f06
          SET payload_json=jsonb_set(jsonb_set(payload_json,'{evaluatedFields}',${JSON.stringify(fields)}::jsonb),
            '{reciprocalRankScores}',${JSON.stringify(ranks)}::jsonb)
          WHERE id=${recordId} AND tenant_id=${headers['x-tenant-id']}`;
        expect((await rest()).status).toBe(503);
        expect((await graph()).status).toBe(503);
        await expect(read(filters)).rejects.toMatchObject({ code: status.UNAVAILABLE });
      }
      await prisma.$executeRaw`UPDATE documenso_core_f06_state_f06
        SET payload_json=jsonb_set(jsonb_set(payload_json,'{reciprocalRankScores}','[]'::jsonb),'{evaluatedFields,0,visible}','"false"'::jsonb)
        WHERE id=${recordId} AND tenant_id=${headers['x-tenant-id']}`;
      expect((await rest()).status).toBe(503);
      expect((await graph()).status).toBe(503);
      await expect(read(filters)).rejects.toMatchObject({ code: status.UNAVAILABLE });
      // A rejected SQL projection is NULL, never a valid empty score list.
      await prisma.$executeRaw`UPDATE documenso_core_f06_state_f06
        SET payload_json=jsonb_set(jsonb_set(payload_json,'{evaluatedFields,0,visible}','true'::jsonb),
          '{reciprocalRankScores}',jsonb_build_object('invalid',true))
        WHERE id=${recordId} AND tenant_id=${headers['x-tenant-id']}`;
      expect((await rest()).status).toBe(503);
      expect((await graph()).status).toBe(503);
      await expect(read(filters)).rejects.toMatchObject({ code: status.UNAVAILABLE });
    } finally {
      client.close();
      server.forceShutdown();
    }
  });
});

it('intersects live sender and policy grants even when the sender is revoked during a retry', async () => {
  const token = randomBytes(32).toString('hex');
  let mode: 'allow' | 'partial' | 'down' | 'revoke' = 'allow';
  let attempts = 0;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const part of req) {
      body += part;
    }
    const { actorId, tenantId, ids } = JSON.parse(body);
    if (req.headers.authorization !== 'Bearer ' + token) {
      res.writeHead(401).end();
      return;
    }
    attempts++;
    if (mode === 'down' || (mode === 'revoke' && attempts === 1)) {
      res.writeHead(attempts === 1 ? 429 : 503).end();
      return;
    }
    if (mode === 'revoke') {
      await prisma.user.update({
        where: {
          id: Number(actorId),
        },
        data: {
          disabled: true,
        },
      });
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ actorId, tenantId, ids, bitmap: mode === 'partial' ? 1 : 3 }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Missing policy service');
    }
    await checkLockedDraft(
      undefined,
      async ({ route, filters, headers }) => {
        const read = () =>
          route.request('/documenso/dynamic-fields/query?' + new URLSearchParams(filters), { headers });
        mode = 'partial';
        attempts = 0;
        expect((await read()).status).toBe(404);
        expect(attempts).toBe(1);
        mode = 'down';
        attempts = 0;
        expect((await read()).status).toBe(503);
        expect(attempts).toBe(4);
        mode = 'revoke';
        attempts = 0;
        expect((await read()).status).toBe(404);
        expect(attempts).toBe(2);
        expect((await read()).status).toBe(404);
        expect(attempts).toBe(2);
      },
      { url: 'http://127.0.0.1:' + address.port, token },
    );
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

it('isolates R22 outages, probes once without credentials and still requires fresh scope after recovery', async () => {
  const token = randomBytes(32).toString('hex');
  const probes: (string | undefined)[] = [];
  const calls: string[] = [];
  let healthy = false;
  const service = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      probes.push(req.headers.authorization);
      res.writeHead(healthy ? 204 : 503).end();
      return;
    }
    if (req.method !== 'POST' || req.url !== '/policy' || req.headers.authorization !== 'Bearer ' + token) {
      res.writeHead(401).end();
      return;
    }
    let body = '';
    for await (const chunk of req) {
      body += chunk;
    }
    const { tenantId, actorId, ids } = JSON.parse(body);
    calls.push(tenantId);
    if (!healthy && tenantId === 'north') {
      res.writeHead(503, { 'retry-after': '1' }).end();
      return;
    }
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ tenantId, actorId, ids, bitmap: tenantId === 'north' ? 1 : 3 }));
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  try {
    const address = service.address();
    if (!address || typeof address === 'string') {
      throw new Error('Missing loopback address');
    }
    let time = 100;
    const env = {
      DOCUMENSO_F06_POLICY_URL: 'http://127.0.0.1:' + address.port + '/policy',
      DOCUMENSO_F06_POLICY_TOKEN: token,
    };
    expect(() => queryPolicy({ ...env, NEXTAUTH_SECRET: token })).toThrow();
    for (const endpoint of ['http://example.org', 'https://user:pass@host.test', 'https://host.test/?secret=x']) {
      expect(() => queryPolicy({ ...env, DOCUMENSO_F06_POLICY_URL: endpoint })).toThrow(
        'Invalid query policy endpoint',
      );
    }
    const policy = queryPolicy(env, () => time);
    if (!policy) {
      throw new Error('Expected a configured policy');
    }
    const lookup = (tenantId: string) => policy.bitmap({ tenantId, actorId: '2' } as ProdPrincipal, ['doc', 'tpl']);
    await expect(lookup('north')).rejects.toThrow();
    time += 30000;
    for (let i = 0; i < 5; i++) {
      await expect(lookup('north')).rejects.toThrow('Invalid policy response');
    }
    time += 14999;
    await expect(lookup('north')).rejects.toThrow('circuit open');
    expect(calls).toHaveLength(6);
    expect(await lookup('south')).toBe(3);
    time++;
    await expect(lookup('north')).rejects.toThrow('probe failed');
    healthy = true;
    time += 14999;
    await expect(lookup('north')).rejects.toThrow('circuit open');
    time++;
    const first = lookup('north');
    await expect(lookup('north')).rejects.toThrow('circuit open');
    expect(await first).toBe(1);
    expect(probes).toEqual([undefined, undefined]);
    expect(calls.slice(6)).toEqual(['south', 'north']);
    for (let i = 0; i < 6; i++) {
      expect(await lookup('north')).toBe(1);
    }
    expect(probes).toHaveLength(2);
  } finally {
    service.closeAllConnections();
    service.close();
  }
});
