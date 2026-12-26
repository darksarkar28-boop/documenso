import { prisma } from '@documenso/prisma';
import { createLiveF09Route } from '../../../apps/remix/server/api/prod-batch-2/f09-mount';
import { verifyStudioFeature } from '../../prod-foundation/feature-contract';

verifyStudioFeature('R33-F09', createLiveF09Route, (tenants) =>
  prisma.documensoReliabilityIncidentsF09.deleteMany({ where: { tenant_id: { in: tenants } } }),
);
