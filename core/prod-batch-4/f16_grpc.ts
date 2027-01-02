import { fileURLToPath } from 'node:url';
import {
  type handleUnaryCall,
  loadPackageDefinition,
  Metadata,
  Server,
  ServerCredentials,
  type ServiceClientConstructor,
  status,
} from '@grpc/grpc-js';
import { loadSync } from '@grpc/proto-loader';
import { createLiveF16Route } from '../../apps/remix/server/api/prod-batch-4/f16-mount';
import { F16_DEDICATED_BASE_PATH } from '../../apps/remix/server/api/prod-batch-4/f16-sdk-api-grants';

import { grantManagement, header } from './f16_management';

const definition = loadSync(fileURLToPath(new URL('../../sdk/v1/contract.proto', import.meta.url)));
export const Contracts = (
  loadPackageDefinition(definition) as unknown as {
    documenso: { sdk: { v1: { Contracts: ServiceClientConstructor } } };
  }
).documenso.sdk.v1.Contracts;

type Grant = { apiVersion: string; contractFingerprint: string; openApiSchemaSha256: string };

const MANAGEMENT_RPC_NAMES = [
  'listGrants',
  'createGrant',
  'getGrant',
  'updateGrant',
  'deleteGrant',
  'watchGrant',
] as const;
// Only bind on loopback. The sidecar terminates TLS and shares the HTTP
// handler's feature gates, grant validation and PostgreSQL quota bucket.
export async function serveGrantDiscovery(
  env: Record<string, string | undefined>,
  privateKey: Buffer,
  certificate: Buffer,
  port: number,
) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('Invalid discovery port');
  }
  const route = createLiveF16Route(env);
  const getGrantContract: handleUnaryCall<{ id?: string }, Grant> = async (call, done) => {
    const { id } = call.request;
    const tenant = header(call.metadata, 'x-tenant-id');
    const authorization = header(call.metadata, 'authorization');
    if (!id || !/^[a-zA-Z0-9_-]{1,160}$/.test(id)) {
      done({ code: status.INVALID_ARGUMENT, details: 'Invalid grant ID' });
      return;
    }
    if (!tenant || !authorization) {
      done({ code: status.UNAUTHENTICATED, details: 'Invalid grant' });
      return;
    }
    try {
      const response = await route.request(`${F16_DEDICATED_BASE_PATH}/${id}/contract`, {
        headers: { 'x-tenant-id': tenant, authorization },
      });
      if (response.status === 401) {
        done({ code: status.UNAUTHENTICATED, details: 'Invalid grant' });
      } else if (response.status === 429) {
        const trailers = new Metadata();
        for (const name of ['retry-after', 'ratelimit-limit', 'ratelimit-remaining']) {
          const value = response.headers.get(name);
          if (value !== null && /^\d+$/.test(value)) {
            trailers.set(name, value);
          }
        }
        done({ code: status.RESOURCE_EXHAUSTED, details: 'Grant quota exceeded', metadata: trailers });
      } else if (response.status === 200) {
        done(null, (await response.json()) as Grant);
      } else {
        done({ code: status.UNAVAILABLE, details: 'Discovery unavailable' });
      }
    } catch {
      done({ code: status.UNAVAILABLE, details: 'Discovery unavailable' });
    }
  };
  const management = grantManagement(env);
  const implementation = { getGrantContract, ...management };
  for (const name of MANAGEMENT_RPC_NAMES) {
    if (typeof implementation[name] !== 'function') {
      throw new Error(`Incomplete SDK grant gRPC registration: missing ${name}`);
    }
  }

  const credentials = ServerCredentials.createSsl(null, [{ private_key: privateKey, cert_chain: certificate }]);
  const server = new Server({ 'grpc.max_receive_message_length': 8192, 'grpc.max_concurrent_streams': 64 });
  server.addService(Contracts.service, implementation);
  const bound = await new Promise<number>((resolve, reject) => {
    server.bindAsync(`127.0.0.1:${port}`, credentials, (error, actual) => {
      if (error) {
        server.forceShutdown();
        reject(error);
      } else {
        resolve(actual);
      }
    });
  });
  return { server, port: bound };
}
