import { setTimeout as sleep } from 'node:timers/promises';
import { prisma } from '@documenso/prisma';
import { dispatchNext } from '../../core/prod-batch-3/f13_delivery';
import { queueConfig } from '../../core/prod-batch-3/f13_subscriptions';

const run = async () => {
  const config = queueConfig(process.env);
  if (!config) {
    throw new Error('No valid CloudEvents worker configuration');
  }
  let running = true;
  const stop = () => {
    running = false;
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  do {
    for (const route of config.routes) {
      if (!running) {
        break;
      }
      try {
        const outcome = await dispatchNext(process.env, route.id);
        if (outcome !== 'IDLE') {
          console.log(JSON.stringify({ subscription: route.id, outcome }));
        }
      } catch {
        console.error('CloudEvents poll failed', route.id);
        process.exitCode = 1;
      }
    }
    if (process.argv.includes('--once')) {
      break;
    }
    await sleep(1000);
  } while (running);
};
run()
  .catch(() => {
    console.error('Cannot start CloudEvents worker');
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
