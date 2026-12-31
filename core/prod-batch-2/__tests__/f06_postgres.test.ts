import { prisma } from '@documenso/prisma';
import { createLiveF06Route } from '../../../apps/remix/server/api/prod-batch-2/f06-mount';
import { verifyStudioFeature } from '../../prod-foundation/feature-contract';

verifyStudioFeature('R33-F06', createLiveF06Route, (tenants) =>
  prisma.documensoCoreF06StateF06.deleteMany({ where: { tenant_id: { in: tenants } } }),
);
