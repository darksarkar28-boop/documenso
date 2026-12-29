import { prisma } from '@documenso/prisma';
import { deliverCompletion } from '../core/prod-batch-1/f04_webhook';

async function deliver() {
  for (let i = 0; i < 50; i++) {
    const result = await deliverCompletion(process.env);
    if (result === 'IDLE') {
      break;
    }
    console.log('Embedded completion', result);
    if (result !== 'DELIVERED') {
      process.exitCode = 1;
    }
  }
}
deliver()
  .catch(() => {
    console.error('Embedded callback worker failed');
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
