import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  type Client,
  type ClientReadableStream,
  credentials,
  loadPackageDefinition,
  Metadata,
  ServerCredentials,
} from '@grpc/grpc-js';
import { loadSync } from '@grpc/proto-loader';
import { serve } from '@hono/node-server';
import { tableFromIPC } from 'apache-arrow';
import { createLiveF06Route } from '../../apps/remix/server/api/prod-batch-2/f06-mount';
import { protoPath, startFormulaFlight } from '../../core/prod-batch-2/f06_flight';
import { signProdBearerToken } from '../../core/prod-foundation/prod_auth_guard';

type Frame = { dataHeader: Buffer; dataBody: Buffer; appMetadata: Buffer };
type Service = new (
  host: string,
  options: ReturnType<typeof credentials.createInsecure>,
) => Client & {
  doGet(ticket: { ticket: Buffer }, metadata: Metadata, options: { deadline: number }): ClientReadableStream<Frame>;
};
type Page = { items: { id: string; status: string; version: number; fields: unknown[] }[]; next: string };

export async function verifyFormulaTransports(
  input: { documentId: string; templateId: string; status: string; limit: number },
  principal: { tenantId: string; actorId: string; email: string },
  secret: string,
) {
  const { tenantId, actorId, email } = principal;
  const route = createLiveF06Route({
    DOCUMENSO_PROD_SIGNING_SECRET: secret,
    DOCUMENSO_PROD_FEATURES: 'R33-F06',
    DOCUMENSO_PROD_TENANTS_R33_F06: tenantId,
  });
  const token = signProdBearerToken(
    { tenantId, actorId, email, roles: ['admin'], exp: Math.floor(Date.now() / 1000) + 180 },
    secret,
  );
  const headers = { 'x-tenant-id': tenantId, authorization: 'Bearer ' + token };
  const meta = new Metadata();
  for (const [name, value] of Object.entries(headers)) {
    meta.add(name, value);
  }
  const flight = await startFormulaFlight(route, ServerCredentials.createInsecure(), 0);
  const ns = loadPackageDefinition(loadSync(protoPath)) as unknown as {
    arrow: { flight: { protocol: { FlightService: Service } } };
  };
  const client = new ns.arrow.flight.protocol.FlightService('127.0.0.1:' + flight.port, credentials.createInsecure());
  const server = serve({ fetch: route.fetch, hostname: '127.0.0.1', port: 0 });
  try {
    if (!server.listening) {
      await once(server, 'listening');
    }
    const address = server.address();
    assert(address && typeof address !== 'string');
    const path = 'http://127.0.0.1:' + address.port + '/documenso/dynamic-fields/';
    const samples: number[][] = [[], [], []];
    let after: string | undefined;
    for (let round = 0; round < 32; round++) {
      const filters: Record<string, string> = { ...input, limit: String(input.limit) };
      if (after) {
        filters.after = after;
      }
      const args = Object.entries(filters)
        .map(([key, val]) => key + ':' + (key === 'limit' ? val : JSON.stringify(val)))
        .join(',');
      const query = '{plans(' + args + '){items{id status version fields{key value score}} next}}';
      const pages: Page[] = [];
      for (let offset = 0; offset < 3; offset++) {
        const mode = (round + offset) % 3;
        const before = performance.now();
        if (mode < 2) {
          const url =
            mode === 0 ? 'query?' + new URLSearchParams(filters) : 'graphql?query=' + encodeURIComponent(query);
          const response = await fetch(path + url, { headers, signal: AbortSignal.timeout(5000) });
          assert.equal(response.status, 200);
          const data = await response.json();
          pages[mode] = mode === 0 ? data : data.data.plans;
        } else {
          const parts: Buffer[] = [];
          let next = '';
          for await (const item of client.doGet({ ticket: Buffer.from(JSON.stringify(filters)) }, meta, {
            deadline: Date.now() + 5000,
          })) {
            const frame = item as Frame;
            next = JSON.parse(frame.appMetadata.toString()).next;
            const prefix = Buffer.alloc(8);
            prefix.writeInt32LE(-1);
            prefix.writeInt32LE(frame.dataHeader.length, 4);
            parts.push(prefix, frame.dataHeader, frame.dataBody);
          }
          const table = tableFromIPC(Buffer.concat(parts));
          const items = table
            .toArray()
            .map((row) => ({ id: row.id, status: row.status, version: row.version, fields: JSON.parse(row.fields) }));
          pages[mode] = { items, next };
        }
        samples[mode].push(performance.now() - before);
      }
      assert.equal(pages[0].items.length, 50);
      assert.equal(pages[0].items[0].fields.length, 63);
      assert(pages[0].next && pages[0].next !== after);
      assert.deepEqual(pages[1], pages[0]);
      assert.deepEqual(pages[2], pages[0]);
      after = pages[0].next;
    }
    return samples.map((series) => series.sort((a, b) => a - b)[Math.ceil(series.length * 0.95) - 1]);
  } finally {
    client.close();
    flight.server.forceShutdown();
    server.close();
  }
}
