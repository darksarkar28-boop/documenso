import { connect } from 'node:http2';

type Reference = { objectType: string; objectId: string };
export type PermissionRequest = {
  resource: Reference;
  permission: string;
  subject: { object: Reference };
  consistency: { fullyConsistent: true } | { atLeastAsFresh: { token: string } };
};

const method = '/contracts.auth.rebac.grpc.v1.PermissionsService/CheckPermission';
const maxBytes = 16384;
const contentType = 'application/grpc+json';

// A gRPC success requires exactly one uncompressed message and a successful
// trailer. HTTP 200 alone cannot authorize a mutation.
export const requestOwnerDecision = async (
  origin: URL,
  secret: string,
  input: PermissionRequest,
  signal: AbortSignal,
) => {
  signal.throwIfAborted();
  const session = connect(origin.origin);
  try {
    return await new Promise<Response>((resolve, reject) => {
      session.on('error', reject);
      const call = session.request(
        {
          ':method': 'POST',
          ':path': method,
          'content-type': contentType,
          'grpc-timeout': '1500m',
          te: 'trailers',
          authorization: 'Bearer ' + secret,
        },
        { signal },
      );
      let status: string | undefined;
      let accepted = false;
      let size = 0;
      const parts: Buffer[] = [];
      call.on('error', reject);
      call.on('aborted', () => reject(new Error('Incomplete permission call')));
      call.on('response', (headers) => {
        accepted =
          headers[':status'] === 200 && headers['content-type'] === contentType && headers['grpc-status'] === undefined;
      });
      call.on('trailers', (headers) => {
        const value = headers['grpc-status'];
        status = typeof value === 'string' ? value : undefined;
      });
      call.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes + 5) {
          call.destroy(new Error('Oversized permission reply'));
          return;
        }
        parts.push(chunk);
      });
      call.once('end', () => {
        if (accepted && (status === '14' || status === '8')) {
          resolve(new Response(null, { status: status === '14' ? 503 : 429 }));
          return;
        }
        const data = Buffer.concat(parts);
        if (!accepted || status !== '0' || size <= 5 || data[0] !== 0 || data.readUInt32BE(1) !== size - 5) {
          resolve(new Response(null, { status: 400 }));
          return;
        }
        resolve(new Response(new Uint8Array(data.subarray(5)), { headers: { 'content-type': 'application/json' } }));
      });
      const bytes = Buffer.from(JSON.stringify(input));
      const frame = Buffer.alloc(5);
      frame.writeUInt32BE(bytes.length, 1);
      call.end(Buffer.concat([frame, bytes]));
    });
  } finally {
    session.destroy();
  }
};
