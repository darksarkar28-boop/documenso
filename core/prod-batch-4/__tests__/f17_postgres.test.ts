import { prisma } from '@documenso/prisma';
import { expect } from 'vitest';
import { createLiveF17Route } from '../../../apps/remix/server/api/prod-batch-4/f17-mount';
import { verifyStudioFeature } from '../../prod-foundation/feature-contract';

verifyStudioFeature(
  'R33-F17',
  createLiveF17Route,
  (tenants) => prisma.documensoStoragePartitionCatalogF17.deleteMany({ where: { tenant_id: { in: tenants } } }),
  {},
  async ({ app, id, path, headers }) => {
    const archive = (backupChecksumHex?: string) =>
      app.request(`${path}/${id}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ expectedVersion: 1, status: 'ARCHIVED', backupChecksumHex }),
      });
    expect((await archive()).status).toBe(409);
    const refused = await archive('a'.repeat(64));
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ error: 'ARCHIVE_VERIFIER_UNAVAILABLE' });
    return async () => {
      const record = await prisma.documensoStoragePartitionCatalogF17.findUniqueOrThrow({ where: { id } });
      expect(record.status).toBe('ACTIVE');
      expect(record.version).toBe(2);
    };
  },
);
