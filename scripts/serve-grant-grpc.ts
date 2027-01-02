import { readFileSync } from 'node:fs';
import { serveGrantDiscovery } from '../core/prod-batch-4/f16_grpc';

async function main() {
  const [key, chain, port = '50051'] = process.argv.slice(2);
  if (!key || !chain || !/^[1-9]\d{0,4}$/.test(port)) {
    throw new Error('Expected key path, certificate chain path and optional port');
  }
  const discovery = await serveGrantDiscovery(process.env, readFileSync(key), readFileSync(chain), Number(port));
  console.info(`Grant discovery listening on 127.0.0.1:${discovery.port}`);
  function stop() {
    const timer = setTimeout(() => discovery.server.forceShutdown(), 5000);
    timer.unref();
    discovery.server.tryShutdown(() => clearTimeout(timer));
  }
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
void main().catch(() => {
  console.error('Could not start the TLS grant discovery service. Check the certificate, key, configuration and port.');
  process.exitCode = 1;
});
