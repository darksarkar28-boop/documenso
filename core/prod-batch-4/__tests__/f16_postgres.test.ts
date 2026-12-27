import { prisma } from '@documenso/prisma';
import { expect } from 'vitest';
import { createLiveF16Route, sdkGrantBucket } from '../../../apps/remix/server/api/prod-batch-4/f16-mount';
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
    const bucket = sdkGrantBucket(tenant, id);
    try {
      const burst = await Promise.all(
        Array.from({ length: 12 }, (_, index) =>
          index % 2
            ? access(key, tenant)
            : app.request(`/api/v2/documenso/sdk-api-grants/${id}/contract`, {
                headers: { authorization: `Bearer ${key}`, 'x-tenant-id': tenant },
              }),
        ),
      );
      expect(burst.filter((response) => response.status === 200)).toHaveLength(9);
      expect(
        burst.filter((response) => response.status === 429 && response.headers.get('Retry-After') === '60'),
      ).toHaveLength(3);
      await prisma.$executeRaw`UPDATE documenso_prod_tenant_limits SET refilled_at=clock_timestamp()-interval '61 seconds' WHERE tenant_id=${bucket}`;
      const renewed = await access(key, tenant);
      expect(renewed.status).toBe(200);
      expect(renewed.headers.get('RateLimit-Remaining')).toBe('9');
    } finally {
      await prisma.$executeRaw`DELETE FROM documenso_prod_tenant_limits WHERE tenant_id=${bucket}`;
    }
    return async () => {
      expect((await access(key, tenant)).status).toBe(401);
    };
  },
);
