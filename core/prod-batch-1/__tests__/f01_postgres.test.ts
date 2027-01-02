import { prisma } from '@documenso/prisma';
import { createLiveF01Route } from '../../../apps/remix/server/api/prod-batch-1/f01-mount';
import { verifyStudioFeature } from '../../prod-foundation/feature-contract';

verifyStudioFeature('R33-F01', createLiveF01Route, (tenants) =>
  prisma.documensoCoreF01StateF01.deleteMany({ where: { tenant_id: { in: tenants } } }),
);
