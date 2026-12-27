import { expect, it } from 'vitest';
import { f03OcrTokenSchema, proposeAutoFieldsFromOcrTokens } from '../f03_auto_fields';
import { parseTesseract } from '../f03_tesseract';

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

it('maps Tesseract words to their rendered pages and rejects malformed geometry and oversized imports', () => {
  const rows = [
    'level page_num block_num par_num line_num word_num left top width height conf text',
    '1 1 0 0 0 0 0 0 500 750 -1 ',
    '5 1 1 1 1 1 50 500 120 30 93.5 Signature',
  ];
  const input = rows.map((line) => line.replaceAll(' ', '\t')).join('\r\n');
  const tokens = parseTesseract(input).map((token) => f03OcrTokenSchema.parse(token));
  expect(tokens).toMatchObject([{ page: 1, text: 'Signature', x: 0.1, width: 0.24, confidence: 0.935 }]);
  expect(proposeAutoFieldsFromOcrTokens(tokens)).toMatchObject([{ fieldType: 'SIGNATURE' }]);
  for (const bad of [
    input.replace('500\t750', '100\t750'),
    input.replace('93.5', 'NaN'),
    input.replace('Signature', 'A\u202eB'),
    input.repeat(10000),
    input + '\n' + (rows[2].replaceAll(' ', '\t') + '\n').repeat(500),
  ]) {
    expect(() => parseTesseract(bad)).toThrow();
  }
});
