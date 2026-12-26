import { prisma } from '@documenso/prisma';
import { expect } from 'vitest';
import { createLiveF16Route } from '../../../apps/remix/server/api/prod-batch-4/f16-mount';
import { verifyStudioFeature } from '../../prod-foundation/feature-contract';

verifyStudioFeature(
  'R33-F16',
  createLiveF16Route,
  (tenants) => prisma.documensoApiKeyGrantsF16.deleteMany({ where: { tenant_id: { in: tenants } } }),
  {},
  async ({ app, path, tenant, created, replay, id }) => {
    const key = String(created.issuedKey);
    expect(key).toMatch(/^sdk_[A-Za-z0-9_-]{43}$/);
    expect(replay).not.toHaveProperty('issuedKey');
    const stored = await prisma.documensoApiKeyGrantsF16.findFirstOrThrow({ where: { id, tenant_id: tenant } });
    expect(JSON.stringify(stored)).not.toContain(key);
    const access = (value: string, org: string) =>
      app.request(`${path}/${id}/contract`, { headers: { authorization: `Bearer ${value}`, 'x-tenant-id': org } });
    expect((await access(key, tenant)).status).toBe(200);
    expect((await access(key, 'unrelated')).status).toBe(401);
    expect((await access(`${key}a`, tenant)).status).toBe(401);
    return async () => {
      expect((await access(key, tenant)).status).toBe(401);
    };
  },
);
