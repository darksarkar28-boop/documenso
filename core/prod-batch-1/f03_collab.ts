import type { Hono } from 'hono';
import { WebSocket, WebSocketServer } from 'ws';
import type { ProdAuthGuard } from '../prod-foundation/prod_auth_guard';
import { f03UpdateSchema } from './f03_auto_fields';
import type { WatchedPlacement } from './f03_revisions';

type Snapshot = { version: number; bytes: Buffer };
type UpdateBatch = Map<string, Promise<Snapshot | null>>;

// Loopback reverse-proxy target. A binary frame is a versioned UTF-8 JSON
// delta. Never broadcast a writer's record to another principal.
export function placementSockets(
  app: Hono,
  port: number,
  guard?: ProdAuthGuard,
  revisions?: (watches: WatchedPlacement[]) => Promise<Set<string>>,
) {
  const server = new WebSocketServer({ host: '127.0.0.1', port, maxPayload: 131072, perMessageDeflate: false });
  const peers = new Map<
    WebSocket,
    { key: string; current: () => WatchedPlacement; refresh: (batch?: UpdateBatch) => Promise<void> }
  >();

  // A process-local broadcast cannot see HTTP commits or another worker's
  // writes. Compare only tenant, placement ID and version in one batch per
  // tick. Every changed snapshot still goes through a fresh authorized GET.
  let checking = false;
  let lastAuth = Date.now();
  let activeUntil = 0;
  const check = async () => {
    if (checking || !revisions || !peers.size) {
      return;
    }
    checking = true;
    try {
      const watches = new Map<string, WatchedPlacement>();
      for (const peer of peers.values()) {
        const placement = peer.current();
        if (placement.version < (watches.get(peer.key)?.version ?? Infinity)) {
          watches.set(peer.key, placement);
        }
      }
      const recheck = Date.now() - lastAuth >= 30000;
      const changed = recheck ? new Set(watches.keys()) : await revisions([...watches.values()]);
      if (recheck) {
        lastAuth = Date.now();
      }
      if (!changed.size) {
        return;
      }
      activeUntil = Date.now() + 1000;
      const batch: UpdateBatch = new Map();
      await Promise.all([...peers.values()].filter((p) => changed.has(p.key)).map((p) => p.refresh(batch)));
    } catch {
      // Reconnect from committed state after losing the revision source.
      for (const peer of peers.keys()) {
        peer.close(1011, 'Snapshot check unavailable');
      }
    } finally {
      checking = false;
    }
  };
  if (revisions) {
    let closed = false;
    let timer: NodeJS.Timeout;
    const tick = async () => {
      const start = Date.now();
      await check();
      if (closed) {
        return;
      }
      const interval = activeUntil > Date.now() ? 5 : 16;
      timer = setTimeout(() => void tick(), Math.max(1, interval - (Date.now() - start)));
      timer.unref();
    };
    void tick();
    server.once('close', () => {
      closed = true;
      clearTimeout(timer);
    });
  }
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
    const path = `/api/v2/documenso/auto-fields/${match[1]}`;
    const headers = { authorization, 'x-tenant-id': tenant, 'content-type': 'application/json' };
    let busy = false;
    let version = 0;
    const send = (bytes: Buffer) => {
      if (socket.readyState !== WebSocket.OPEN) {
        return;
      }
      if (socket.bufferedAmount > 262144) {
        socket.close(1013);
        return;
      }
      socket.send(bytes);
    };
    const emit = (data: unknown) => send(Buffer.from(JSON.stringify(data)));
    const readSnapshot = async (): Promise<Snapshot | null> => {
      const res = await app.request(path, { headers });
      if (!res.ok) {
        await res.body?.cancel();
        return null;
      }
      const { record } = await res.json();
      return { version: record.version, bytes: Buffer.from(JSON.stringify({ type: 'snapshot', version: 1, record })) };
    };
    // Only the live, scoped admin guard can enable sharing. Recheck every
    // bearer before joining a read, even for another socket of the same actor.
    // The GET still performs the envelope and membership checks for this actor.
    const snapshotFor = async (batch?: UpdateBatch) => {
      if (!guard || !batch) {
        return readSnapshot();
      }
      const auth = await guard.authenticate(
        { authorization, requestedTenantId: tenant },
        { requiredRole: 'admin', expectedTenantId: tenant },
      );
      if (!auth.ok || auth.principal.tenantId !== tenant || auth.principal.authMethod !== 'hmac_bearer') {
        return null;
      }
      const { actorId, email, roles } = auth.principal;
      const scope = JSON.stringify([key, actorId, email, roles]);
      const pending = batch.get(scope);
      if (pending) {
        return pending;
      }
      const read = readSnapshot();
      batch.set(scope, read);
      return read;
    };
    const refresh = async (batch?: UpdateBatch) => {
      try {
        const snapshot = await snapshotFor(batch);
        if (!snapshot) {
          socket.close(1008, 'Access denied');
          return;
        }
        if (snapshot.version > version) {
          version = snapshot.version;
          send(snapshot.bytes);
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
      let input: ReturnType<typeof f03UpdateSchema.parse>;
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
        // A separate map per committed delta prevents stale joins across edits.
        const batch: UpdateBatch = new Map();
        await Promise.all([...peers.values()].filter((p) => p.key === key).map((p) => p.refresh(batch)));
      } catch {
        socket.close(1011);
      } finally {
        busy = false;
      }
    });
    await refresh();
    if (socket.readyState === WebSocket.OPEN) {
      peers.set(socket, { key, current: () => ({ tenant, id: match[1], version }), refresh });
    }
  });
  return server;
}
