import { prisma } from '@documenso/prisma';
import { replayPriority } from '../core/prod-batch-3/f11_priority';

async function run() {
  let total = 0;
  for (let batch = 0; batch < 64; batch++) {
    const sent = await replayPriority(process.env);
    total += sent;
    if (!sent) {
      break;
    }
  }
  console.log('Replayed priority spans', total);
}
run()
  .catch(() => {
    console.error('Priority replay failed');
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
