import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import {
  type Client,
  type ClientReadableStream,
  credentials,
  loadPackageDefinition,
  Metadata,
  ServerCredentials,
} from '@grpc/grpc-js';
import { loadSync } from '@grpc/proto-loader';
import { tableFromIPC } from 'apache-arrow';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import type { ProdPrincipal } from '../../prod-foundation/prod_auth_guard';
import { protoPath, startFormulaFlight } from '../f06_flight';
import { queryPolicy } from '../f06_query';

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
    const started = performance.now();
    await expect(provider?.bitmap({ ...principal, tenantId: 'stalled' }, ['d', 't'])).rejects.toThrow();
    expect(performance.now() - started).toBeLessThan(500);
  } finally {
    service.closeAllConnections();
    service.close();
  }
});
