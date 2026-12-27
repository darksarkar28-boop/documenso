import { prisma } from '@documenso/prisma';
import { createLiveF11Route } from '../../../apps/remix/server/api/prod-batch-3/f11-mount';
import { verifyStudioFeature } from '../../prod-foundation/feature-contract';

verifyStudioFeature('R33-F11', createLiveF11Route, (tenants) =>
  prisma.documensoTelemetrySloWindowsF11.deleteMany({ where: { tenant_id: { in: tenants } } }),
);
