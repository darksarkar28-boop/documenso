import { env } from 'node:process';
import { prisma } from '@documenso/prisma';
import { policyReceiver, replayPolicyChanges } from '../core/prod-batch-2/f09_outbox';

async function run() {
  const key = env.DOCUMENSO_R22_OUTBOX_SECRET;
  if (!key || key === env.DOCUMENSO_SPICEDB_TOKEN || key === env.DOCUMENSO_PROD_SIGNING_SECRET) {
    throw new Error('Configure a dedicated receiver secret');
  }
  const stats = await replayPolicyChanges(policyReceiver(env.DOCUMENSO_R22_OUTBOX_URL ?? '', key));
  console.log(stats);
  if (stats.retried) {
    process.exitCode = 1;
  }
}
run()
  .catch(() => {
    console.error('R22 replay failed');
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
