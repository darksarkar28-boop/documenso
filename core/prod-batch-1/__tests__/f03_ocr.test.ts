import { expect, it } from 'vitest';
import { f03OcrTokenSchema, proposeAutoFieldsFromOcrTokens } from '../f03_auto_fields';

it('normalizes OCR text and rejects control characters, expansion overflow and off-page boxes', () => {
  const box = { page: 1, x: 0.1, y: 0.2, width: 0.3, height: 0.04, text: ' Ｓｉｇｎａｔｕｒｅ ' };
  const parsed = f03OcrTokenSchema.parse(box);
  expect(proposeAutoFieldsFromOcrTokens([parsed])).toMatchObject([{ fieldType: 'SIGNATURE' }]);
  for (const bad of [
    { text: 'Sign\u202eature' },
    { text: '  ' },
    { text: 'ﬃ'.repeat(100) },
    { page: 10001 },
    { x: 0.9 },
    { height: 1 },
  ]) {
    expect(f03OcrTokenSchema.safeParse({ ...box, ...bad }).success).toBe(false);
  }
});
