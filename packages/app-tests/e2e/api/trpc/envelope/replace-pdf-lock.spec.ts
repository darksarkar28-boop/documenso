import { readFileSync } from 'node:fs';
import path from 'node:path';
import { AppErrorCode } from '@documenso/lib/errors/app-error';
import { SignatureLevel } from '@documenso/lib/types/signature-level';
import { prisma } from '@documenso/prisma';
import { seedBlankDocument } from '@documenso/prisma/seed/documents';
import { seedUser } from '@documenso/prisma/seed/users';
import { expect, test } from '@playwright/test';
import { DocumentStatus } from '@prisma/client';

import { apiSignin, WEBAPP_ORIGIN_HEADERS } from '../../../fixtures/authentication';

for (const signatureLevel of [SignatureLevel.AES, SignatureLevel.QES]) {
  test(`rejects PDF replacement before processing an item in a pending ${signatureLevel} envelope`, async ({
    page,
  }) => {
    const { user, team } = await seedUser();
    const envelope = await seedBlankDocument(user, team.id, { internalVersion: 2 });
    const item = await prisma.envelopeItem.findFirstOrThrow({ where: { envelopeId: envelope.id } });
    await prisma.envelope.update({
      where: { id: envelope.id },
      data: { signatureLevel, status: DocumentStatus.PENDING },
    });
    await apiSignin({ page, email: user.email, redirectPath: `/t/${team.url}/documents` });

    const file = readFileSync(path.resolve(__dirname, '../../../../../../assets/example.pdf'));
    for (const envelopeItemId of [item.id, 'missing']) {
      const result = await page.request.post('/api/trpc/envelope.item.replacePdf', {
        headers: { ...WEBAPP_ORIGIN_HEADERS, 'x-team-id': team.id.toString() },
        multipart: {
          payload: JSON.stringify({ envelopeId: envelope.id, envelopeItemId }),
          file: { name: 'replacement.pdf', mimeType: 'application/pdf', buffer: file },
        },
      });
      expect(result.status()).toBe(400);
      expect(JSON.stringify(await result.json())).toContain(AppErrorCode.ENVELOPE_TSP_LOCKED);
    }
    expect(await prisma.envelopeItem.findUniqueOrThrow({ where: { id: item.id } })).toEqual(item);
  });
}
