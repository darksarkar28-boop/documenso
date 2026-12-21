import { seedUser } from '@documenso/prisma/seed/users';
import { expect, test } from '@playwright/test';

import { apiSignin } from './fixtures/authentication';

test('studio authenticates the organisation, keeps the selected feature across reload and rejects foreign writes', async ({
  page,
}) => {
  const { user, organisation } = await seedUser();
  const { organisation: other } = await seedUser();
  await apiSignin({ page, email: user.email, redirectPath: '/prod-studio?feature=R33-F33' });
  await expect(page.getByRole('combobox', { name: 'Organisation', exact: true })).toHaveValue(organisation.id);
  const feature = page.getByRole('combobox', { name: 'Feature', exact: true });
  await expect(feature).toHaveValue('R33-F33');
  await feature.selectOption('R33-F80');
  await expect(page).toHaveURL(/feature=R33-F80/);
  await page.reload();
  await expect(feature).toHaveValue('R33-F80');
  await expect(page.getByRole('combobox', { name: 'Organisation', exact: true })).toHaveValue(organisation.id);
  const allowed = await page.request.delete('/api/v2/documenso/qes-aadhaar/document', {
    headers: { Origin: new URL(page.url()).origin, 'x-tenant-id': organisation.id },
  });
  expect(allowed.status()).toBe(428);
  expect(await allowed.json()).toMatchObject({ error: 'VERSION_REQUIRED' });
  const result = await page.request.post('/api/v2/documenso/qes-aadhaar', {
    headers: { Origin: new URL(page.url()).origin, 'x-tenant-id': other.id },
    data: {},
  });
  expect([401, 403]).toContain(result.status());
});
