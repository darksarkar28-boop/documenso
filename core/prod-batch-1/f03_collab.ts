import type { Hono } from 'hono';
import { WebSocket, WebSocketServer } from 'ws';
import { f03UpdateSchema } from './f03_auto_fields';

// Loopback reverse-proxy target. A binary frame is a versioned UTF-8 JSON
// delta. Never broadcast a writer's record to another principal.
export function placementSockets(app: Hono, port: number) {
  const server = new WebSocketServer({ host: '127.0.0.1', port, maxPayload: 131072, perMessageDeflate: false });
  const peers = new Map<WebSocket, { key: string; refresh: () => Promise<void> }>();
  server.on('connection', async (socket, request) => {
    const match = /^\/v1\/placements\/([A-Za-z0-9_-]{1,128})$/.exec(request.url ?? '');
    const authorization = request.headers.authorization,
      tenant = request.headers['x-tenant-id'];
    if (
      !match ||
      !authorization?.startsWith('Bearer ') ||
      typeof tenant !== 'string' ||
      !tenant ||
      tenant.includes(',')
    ) {
      socket.close(1008, 'Credentials required');
      return;
    }
    const key = JSON.stringify([tenant, match[1]]);
    const path = '/api/v2/documenso/auto-fields/' + match[1];
    const headers = { authorization, 'x-tenant-id': tenant, 'content-type': 'application/json' };
    let busy = false;
    let version = 0;
    const emit = (data: unknown) => {
      if (socket.readyState !== WebSocket.OPEN) {
        return;
      }
      if (socket.bufferedAmount > 262144) {
        socket.close(1013);
        return;
      }
      socket.send(Buffer.from(JSON.stringify(data)));
    };
    const refresh = async () => {
      try {
        const res = await app.request(path, { headers });
        if (!res.ok) {
          socket.close(1008, 'Access denied');
          return;
        }
        const snapshot = await res.json();
        if (snapshot.record.version > version) {
          version = snapshot.record.version;
          emit({ type: 'snapshot', version: 1, record: snapshot.record });
        }
      } catch {
        socket.close(1011);
      }
    };
    socket.once('close', () => peers.delete(socket));
    socket.on('error', () => peers.delete(socket));
    socket.on('message', async (data, binary) => {
      if (!binary || !Buffer.isBuffer(data)) {
        socket.close(1003);
        return;
      }
      if (!peers.has(socket) || busy) {
        emit({ type: 'retry' });
        return;
      }
      let input;
      try {
        const frame = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
        if (frame.version !== 1 || frame.type !== 'delta') {
          throw Error();
        }
        input = f03UpdateSchema.parse(frame.update);
      } catch {
        emit({ type: 'invalid' });
        return;
      }
      busy = true;
      try {
        const res = await app.request(path, { method: 'PATCH', headers, body: JSON.stringify(input) });
        if (!res.ok) {
          if ([401, 403, 404].includes(res.status)) {
            socket.close(1008);
            return;
          }
          emit({ type: 'rejected', status: res.status });
          if (res.status === 409) {
            await refresh();
          }
          return;
        }
        await Promise.all([...peers.values()].filter((p) => p.key === key).map((p) => p.refresh()));
      } catch {
        socket.close(1011);
      } finally {
        busy = false;
      }
    });
    await refresh();
    if (socket.readyState === WebSocket.OPEN) {
      peers.set(socket, { key, refresh });
    }
  });
  return server;
}
