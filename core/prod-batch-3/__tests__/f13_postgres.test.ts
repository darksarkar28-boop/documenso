import { prisma } from '@documenso/prisma';
import { createLiveF13Route } from '../../../apps/remix/server/api/prod-batch-3/f13-mount';
import { verifyStudioFeature } from '../../prod-foundation/feature-contract';

verifyStudioFeature(
  'R33-F13',
  createLiveF13Route,
  (tenants) => prisma.documensoCloudeventsOutboxF13.deleteMany({ where: { tenant_id: { in: tenants } } }),
  { DOCUMENSO_WEBHOOK_ORIGINS: 'https://example.org' },
);
