import { prisma } from '@documenso/prisma';
import { createLiveF17Route } from '../../../apps/remix/server/api/prod-batch-4/f17-mount';
import { verifyStudioFeature } from '../../prod-foundation/feature-contract';

verifyStudioFeature('R33-F17', createLiveF17Route, (tenants) =>
  prisma.documensoStoragePartitionCatalogF17.deleteMany({ where: { tenant_id: { in: tenants } } }),
);
