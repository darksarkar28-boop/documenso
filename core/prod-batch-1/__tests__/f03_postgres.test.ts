import { prisma } from '@documenso/prisma';
import { createLiveF03Route } from '../../../apps/remix/server/api/prod-batch-1/f03-mount';
import { verifyStudioFeature } from '../../prod-foundation/feature-contract';

verifyStudioFeature('R33-F03', createLiveF03Route, (tenants) =>
  prisma.documensoCoreF03StateF03.deleteMany({ where: { tenant_id: { in: tenants } } }),
);
