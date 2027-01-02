import { prisma } from '@documenso/prisma';
import { createLiveF15Route } from '../../../apps/remix/server/api/prod-batch-3/f15-mount';
import { verifyStudioFeature } from '../../prod-foundation/feature-contract';

verifyStudioFeature('R33-F15', createLiveF15Route, (tenants) =>
  prisma.documensoCiQualitySnapshotsF15.deleteMany({ where: { tenant_id: { in: tenants } } }),
);
