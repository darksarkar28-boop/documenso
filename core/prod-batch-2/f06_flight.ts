import { fileURLToPath } from 'node:url';
import {
  loadPackageDefinition,
  Server,
  type ServerCredentials,
  type ServerWritableStream,
  type ServiceDefinition,
  status,
} from '@grpc/grpc-js';
import { loadSync } from '@grpc/proto-loader';
import { Message, tableFromArrays, tableToIPC } from 'apache-arrow';
import type { Hono } from 'hono';
import type { queryPlans } from './f06_query';

export const protoPath = fileURLToPath(new URL('./flight.proto', import.meta.url));
type Frame = { dataHeader: Buffer; dataBody: Buffer; appMetadata: Buffer };
export function* frames(page: Awaited<ReturnType<typeof queryPlans>>): Generator<Frame> {
  const ipc = Buffer.from(
    tableToIPC(
      tableFromArrays({
        id: page.items.map((item) => item.id),
        status: page.items.map((item) => item.status),
        version: Int32Array.from(page.items, (item) => item.version),
        fields: page.items.map((item) => JSON.stringify(item.fields)),
      }),
      'stream',
    ),
  );
  const appMetadata = Buffer.from(JSON.stringify({ next: page.next }));
  let offset = 0;
  while (offset < ipc.length) {
    const marker = ipc.readInt32LE(offset);
    offset += 4;
    const size = marker === -1 ? ipc.readInt32LE(offset) : marker;
    if (marker === -1) {
      offset += 4;
    }
    if (size === 0) {
      break;
    }
    const dataHeader = ipc.subarray(offset, offset + size);
    offset += size;
    const length = Message.decode(dataHeader).bodyLength;
    const dataBody = ipc.subarray(offset, offset + length);
    offset += length;
    yield { dataHeader, dataBody, appMetadata };
  }
}
export async function startFormulaFlight(app: Hono, credentials: ServerCredentials, port: number) {
  const server = new Server({ 'grpc.max_receive_message_length': 8192 });
  const pkg = loadPackageDefinition(loadSync(protoPath)) as unknown as {
    arrow: { flight: { protocol: { FlightService: { service: ServiceDefinition } } } };
  };
  server.addService(pkg.arrow.flight.protocol.FlightService.service, {
    async doGet(call: ServerWritableStream<{ ticket: Buffer }, Frame>) {
      const reject = (code: number) => call.emit('error', { code, details: 'Formula query unavailable' });
      const auth = call.metadata.get('authorization'),
        tenant = call.metadata.get('x-tenant-id');
      if (
        auth.length !== 1 ||
        tenant.length !== 1 ||
        typeof auth[0] !== 'string' ||
        !/^Bearer [^,\s]+$/.test(auth[0]) ||
        typeof tenant[0] !== 'string' ||
        !tenant[0] ||
        tenant[0].includes(',')
      ) {
        return reject(status.UNAUTHENTICATED);
      }
      let params;
      try {
        const filters = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(call.request.ticket));
        if (
          !filters ||
          typeof filters !== 'object' ||
          Array.isArray(filters) ||
          Object.values(filters).some((value) => !['number', 'string'].includes(typeof value))
        ) {
          throw Error();
        }
        params = new URLSearchParams(filters);
      } catch {
        return reject(status.INVALID_ARGUMENT);
      }
      try {
        const response = await app.request('/documenso/dynamic-fields/query?' + params, {
          headers: { authorization: String(auth[0]), 'x-tenant-id': String(tenant[0]) },
        });
        if (!response.ok) {
          return reject(
            response.status === 400
              ? status.INVALID_ARGUMENT
              : response.status === 401
                ? status.UNAUTHENTICATED
                : response.status >= 500
                  ? status.UNAVAILABLE
                  : status.PERMISSION_DENIED,
          );
        }
        for (const frame of frames(await response.json())) {
          if (call.cancelled) {
            return;
          }
          call.write(frame);
        }
        call.end();
      } catch {
        return reject(status.UNAVAILABLE);
      }
    },
  });
  const bound = await new Promise<number>((resolve, reject) =>
    server.bindAsync('127.0.0.1:' + port, credentials, (err, value) => (err ? reject(err) : resolve(value))),
  );
  return { server, port: bound };
}
