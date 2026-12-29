import { readFileSync } from 'node:fs';
import { qualityReporter } from '../core/prod-batch-3/f15_reporter';

async function run() {
  if (process.env.GITHUB_EVENT_NAME?.startsWith('pull_request')) {
    throw new Error('Use a trusted reporting job');
  }
  const report = JSON.parse(readFileSync(0, 'utf8'));
  const status = await qualityReporter(process.env).publish(report);
  console.log(status);
  if (status !== 'PASSED') {
    process.exitCode = 1;
  }
}
run().catch(() => {
  console.error('Failed to validate or publish the signed Studio quality result');
  process.exitCode = 1;
});
