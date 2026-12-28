import { readFileSync } from 'node:fs';
import { ServerCredentials } from '@grpc/grpc-js';
import { createLiveF06Route } from '../apps/remix/server/api/prod-batch-2/f06-mount';
import { startFormulaFlight } from '../core/prod-batch-2/f06_flight';

const [key, chain, port = '50052'] = process.argv.slice(2);
const credentials = ServerCredentials.createSsl(null, [
  { private_key: readFileSync(key), cert_chain: readFileSync(chain) },
]);
startFormulaFlight(createLiveF06Route(), credentials, Number(port))
  .then(({ server }) => {
    process.once('SIGTERM', () => server.tryShutdown(() => process.exit(0)));
  })
  .catch(() => {
    console.error('Flight listener unavailable');
    process.exitCode = 1;
  });
