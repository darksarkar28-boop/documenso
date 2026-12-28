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
