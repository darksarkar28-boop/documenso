import { prisma } from '@documenso/prisma';
import { runArchiveOperation } from '../../core/prod-batch-4/f17_worker';

runArchiveOperation(process.argv.slice(2), process.env)
  .then((result) => console.log(typeof result === 'string' ? result : JSON.stringify(result)))
  .catch(() => {
    console.error(
      'Archive operation failed. Check tenant enablement, state, archive integrity and storage permissions.',
    );
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
