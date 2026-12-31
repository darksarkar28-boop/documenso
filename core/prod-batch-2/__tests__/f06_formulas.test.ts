import { expect, it } from 'vitest';
import { evaluateSafeCalculatedFields, f06CalculatedFieldSchema, f06CreateSchema } from '../f06_dynamic_fields';

const sum = (key: string, ...operands: string[]) => f06CalculatedFieldSchema.parse({ key, operands, operation: 'SUM' });
it('resolves forward references without changing presentation order', () => {
  const total = sum('total', 'subtotal', 'tax');
  total.visibilityConditions.push({ fieldKey: 'subtotal', operator: 'gt', value: 0 });
  const result = evaluateSafeCalculatedFields([total, sum('subtotal', 'price', 'fee')], { price: 49, fee: 1, tax: 5 });
  expect(result.evaluatedFields.map((field) => [field.key, field.value])).toEqual([
    ['total', 55],
    ['subtotal', 50],
  ]);
});
it('rejects cycles, shadowing, missing operands and non-finite results', () => {
  const b = sum('b', 'price');
  b.visibilityConditions.push({ fieldKey: 'a', operator: 'eq', value: true });
  for (const formulas of [
    [sum('a', 'b'), b],
    [sum('a', 'a')],
    [sum('a', 'unknown')],
    [sum('price', 'tax')],
    [b, b],
    [sum('a', 'tax', 'tax')],
  ]) {
    expect(() => evaluateSafeCalculatedFields(formulas, { price: 10, tax: Number.MAX_VALUE })).toThrow(RangeError);
  }
});

it('requires one unambiguous rank pair per field before storing a query plan', () => {
  const signal = { fieldKey: 'total', lexicalRank: 1, semanticRank: 2 };
  const input = {
    documentId: 'draft',
    templateId: 'form',
    fieldValues: { price: 12 },
    calculatedFields: [sum('total', 'price')],
    rankingSignals: [signal],
  };
  expect(f06CreateSchema.safeParse(input).success).toBe(true);
  expect(f06CreateSchema.safeParse({ ...input, rankingSignals: [signal, { ...signal, lexicalRank: 9 }] }).success).toBe(
    false,
  );
});
