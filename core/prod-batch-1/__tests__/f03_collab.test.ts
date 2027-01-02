import { once } from 'node:events';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { placementSockets } from '../f03_collab';

it('rechecks each peer and tenant on binary updates, rejecting text and stale writes', async () => {
  const app = new Hono();
  let version = 1;
  const path = '/api/v2/documenso/auto-fields/draft';
  app.get(path, (c) =>
    version > 1 && c.req.header('authorization') === 'Bearer revoked'
      ? c.json({}, 403)
      : c.json({ record: { version } }),
  );
  app.patch(path, async (c) => {
    const value = await c.req.json();
    if (value.expectedVersion !== version) {
      return c.json({}, 409);
    }
    return c.json({ version: ++version });
  });
  const host = placementSockets(app, 0);
  await once(host, 'listening');
  const addr = host.address();
  if (!addr || typeof addr === 'string') {
    throw Error();
  }
  const url = 'ws://127.0.0.1:' + addr.port + '/v1/placements/draft';
  const connect = (token: string, tenant = 'a') =>
    new WebSocket(url, { headers: { authorization: 'Bearer ' + token, 'x-tenant-id': tenant } });
  const receive = async (client: WebSocket) => {
    const [data, binary] = await once(client, 'message');
    expect(binary).toBe(true);
    return JSON.parse(data.toString());
  };
  const clients = [connect('writer'), connect('reader'), connect('revoked'), connect('reader', 'b')];
  try {
    const initial = await Promise.all(clients.map(receive));
    expect(initial.every((x) => x.record.version === 1)).toBe(true);
    const [a, b, c, d] = clients;
    let foreign = false;
    d.on('message', () => {
      foreign = true;
    });
    const change = Buffer.from(
      JSON.stringify({
        version: 1,
        type: 'delta',
        update: {
          expectedVersion: 1,
          deltas: [
            {
              operation: 'UPSERT',
              fieldType: 'SIGNATURE',
              fieldId: 'sig',
              recipientRole: 'SIGNER_1',
              page: 1,
              x: 0.1,
              y: 0.2,
              width: 0.2,
              height: 0.1,
              confidence: 1,
              lamportClock: 2,
              actorId: '42',
              vectorClock: { '42': 2 },
            },
          ],
        },
      }),
    );
    const notifications = Promise.all([receive(a), receive(b), once(c, 'close')]);
    a.send(change);
    const [first, second, close] = await notifications;
    expect(first.record.version).toBe(2);
    expect(second).toEqual(first);
    expect(close[0]).toBe(1008);
    a.send(change);
    expect(await receive(a)).toMatchObject({ type: 'rejected', status: 409 });
    expect(foreign).toBe(false);
    b.send('text');
    expect((await once(b, 'close'))[0]).toBe(1003);
  } finally {
    for (const client of clients) {
      client.terminate();
    }
    host.close();
  }
});

it('shares only a current authorized snapshot and closes a revoked socket even for the same sender', async () => {
  const app = new Hono();
  let version = 1;
  const reads: string[] = [];
  const rechecks: string[] = [];
  const path = '/api/v2/documenso/auto-fields/draft';
  const actor = (token?: string | null) => (token === 'Bearer second' ? '43' : '42');
  app.get(path, (c) => {
    const actorId = actor(c.req.header('authorization'));
    reads.push(actorId);
    return c.json({ record: { version, actorId } });
  });
  app.patch(path, (c) => c.json({ version: ++version }));
  const server = placementSockets(app, 0, {
    authenticate: async ({ authorization }) => {
      rechecks.push(authorization ?? '');
      if (authorization === 'Bearer revoked') {
        return { ok: false, status: 403, code: 'FORBIDDEN_ROLE', message: 'revoked', headers: {} };
      }
      return {
        ok: true,
        headers: {},
        principal: {
          tenantId: 'a',
          actorId: actor(authorization),
          email: 'sender@example.org',
          roles: ['admin'],
          authMethod: 'hmac_bearer',
        },
      };
    },
  });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected a loopback port');
  }
  const clients = ['writer', 'same', 'second', 'revoked'].map(
    (name) =>
      new WebSocket(`ws://127.0.0.1:${address.port}/v1/placements/draft`, {
        headers: { authorization: `Bearer ${name}`, 'x-tenant-id': 'a' },
      }),
  );
  const receive = async (socket: WebSocket) => {
    const [bytes, binary] = await once(socket, 'message');
    expect(binary).toBe(true);
    return JSON.parse(bytes.toString()).record;
  };
  try {
    await Promise.all(clients.map(receive));
    reads.length = 0;
    const closed = once(clients[3], 'close');
    for (let i = 1; i <= 2; i++) {
      const replies = Promise.all(clients.slice(0, 3).map(receive));
      clients[0].send(
        Buffer.from(
          JSON.stringify({
            version: 1,
            type: 'delta',
            update: {
              expectedVersion: i,
              deltas: [
                {
                  operation: 'UPSERT',
                  fieldType: 'SIGNATURE',
                  fieldId: 'sig',
                  recipientRole: 'SIGNER_1',
                  page: 1,
                  x: 0.1,
                  y: 0.2,
                  width: 0.2,
                  height: 0.1,
                  confidence: 1,
                  lamportClock: i + 1,
                  actorId: '42',
                  vectorClock: { '42': i + 1 },
                },
              ],
            },
          }),
        ),
      );
      expect(await replies).toEqual(['42', '42', '43'].map((actorId) => ({ version: i + 1, actorId })));
      expect(reads.splice(0).sort()).toEqual(['42', '43']);
      if (i === 1) {
        expect((await closed)[0]).toBe(1008);
      }
    }
    expect(rechecks.filter((t) => t === 'Bearer revoked')).toHaveLength(1);
    expect(rechecks).toHaveLength(7);
  } finally {
    for (const client of clients) {
      client.terminate();
    }
    server.close();
  }
});
