import { prisma } from '@documenso/prisma';
import { createLiveF02Route } from '../../../apps/remix/server/api/prod-batch-1/f02-mount';
import { verifyStudioFeature } from '../../prod-foundation/feature-contract';

verifyStudioFeature('R33-F02', createLiveF02Route, (tenants) =>
  prisma.documensoCoreF02StateF02.deleteMany({ where: { tenant_id: { in: tenants } } }),
);
