import { prisma } from '@documenso/prisma';
import { Hono } from 'hono';
import { createLiveDocumensoAuthGuard } from '../apps/remix/server/api/prod-auth-guard';
import { createLiveF03Route } from '../apps/remix/server/api/prod-batch-1/f03-mount';
import { placementSockets } from '../core/prod-batch-1/f03_collab';
import { changedPlacements } from '../core/prod-batch-1/f03_revisions';
import { tenantFeatureGuard } from '../core/prod-foundation/feature-access';
import { postgresTenantPolicy, protectProductionMutations } from '../core/prod-foundation/tenant-policy';

const app = new Hono();
const guard = createLiveDocumensoAuthGuard(process.env);
app.use('/api/v2/documenso/*', protectProductionMutations(guard, postgresTenantPolicy(prisma)));
app.route('/api/v2', createLiveF03Route());
const host = placementSockets(
  app,
  Number(process.argv[2] ?? 50053),
  tenantFeatureGuard(guard, 'R33-F03', process.env),
  changedPlacements,
);
process.once('SIGTERM', () => {
  for (const peer of host.clients) {
    peer.close(1001);
  }
  host.close(() => void prisma.$disconnect());
});
