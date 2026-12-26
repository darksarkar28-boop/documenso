import { prisma } from '@documenso/prisma';
import { createLiveF21Route } from '../../../apps/remix/server/api/prod-batch-5/f21-mount';
import { verifyStudioFeature } from '../../prod-foundation/feature-contract';

verifyStudioFeature('R33-F21', createLiveF21Route, (tenants) =>
  prisma.documensoPerfBenchmarkRunsF21.deleteMany({ where: { tenant_id: { in: tenants } } }),
);
