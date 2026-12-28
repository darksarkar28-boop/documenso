import path from 'node:path';
import { PDF } from '@libpdf/core';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { expect, it } from 'vitest';
import { checkLockedDraft } from '../../core/prod-batch-2/__tests__/locked-draft';
import { insertPageOverlays } from '../../packages/lib/server-only/pdf/insert-page-overlay';

it('flattens persisted calculated values on the correct pages through the V2 sealing renderer', async () => {
  const database = new URL(process.env.NEXT_PRIVATE_DATABASE_URL ?? '');
  if (!['localhost', '127.0.0.1'].includes(database.hostname)) {
    throw new Error('Use a local disposable database');
  }
  const original = process.cwd();
  try {
    process.chdir(path.join(__dirname, '../../apps/remix'));
    await checkLockedDraft(async (fields) => {
      const pdfDoc = await PDF.create();
      for (let n = 0; n < 3; n++) {
        pdfDoc.addPage({ width: 612, height: 792 });
      }
      await insertPageOverlays({ pdfDoc, fields });
      const bytes = await pdfDoc.save({ useXRefStream: true });
      const task = pdfjs.getDocument({ data: bytes.slice() });
      try {
        const doc = await task.promise;
        expect(doc.numPages).toBe(3);
        const values = [];
        for (let n = 1; n <= doc.numPages; n++) {
          const page = await doc.getPage(n);
          const text = await page.getTextContent();
          values.push(
            text.items
              .map((item) => ('str' in item ? item.str : ''))
              .join('')
              .trim(),
          );
        }
        expect(values).toEqual(['12', '60', '']);
      } finally {
        await task.destroy();
      }
    });
  } finally {
    process.chdir(original);
  }
}, 30000);
