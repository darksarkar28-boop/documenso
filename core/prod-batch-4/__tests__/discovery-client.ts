import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { credentials, Metadata, type ServiceError } from '@grpc/grpc-js';
import { Contracts, serveGrantDiscovery } from '../f16_grpc';

export async function discoveryClient(env: Record<string, string | undefined>) {
  const dir = mkdtempSync(join(tmpdir(), 'grant-tls-'));
  const key = join(dir, 'key.pem');
  const cert = join(dir, 'cert.pem');
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=DNS:localhost,IP:127.0.0.1',
        '-keyout',
        key,
        '-out',
        cert,
      ],
      { stdio: 'pipe' },
    );
    const pem = readFileSync(cert);
    const { port, server } = await serveGrantDiscovery(env, readFileSync(key), pem, 0);
    const client = new Contracts(`127.0.0.1:${port}`, credentials.createSsl(pem), {
      'grpc.ssl_target_name_override': 'localhost',
    });
    const expectedMethods = [
      'listGrants',
      'createGrant',
      'getGrant',
      'updateGrant',
      'deleteGrant',
      'watchGrant',
      'getGrantContract',
    ];
    const clientMethods = client as unknown as Record<string, unknown>;
    for (const method of expectedMethods) {
      if (typeof clientMethods[method] !== 'function') {
        client.close();
        server.forceShutdown();
        throw new Error(`Generated gRPC client is missing ${method}`);
      }
    }
    return {
      client,
      get(id: string, tenant: string, keys: string[]) {
        const metadata = new Metadata();
        metadata.set('x-tenant-id', tenant);
        // HTTP/2 forbids duplicate authorization fields. Also reject a single
        // field containing credentials joined by an intermediary.
        if (keys.length) {
          metadata.set('authorization', keys.map((value) => `Bearer ${value}`).join(', '));
        }
        return new Promise<unknown>((resolve, reject) => {
          client.getGrantContract(
            { id },
            metadata,
            { deadline: Date.now() + 5000 },
            (error: ServiceError | null, result: unknown) => {
              if (error) {
                reject(error);
              } else {
                resolve(result);
              }
            },
          );
        });
      },
      close() {
        client.close();
        server.forceShutdown();
      },
    };
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}
