import { expect, it } from 'vitest';
import { evaluateSafeCalculatedFields, f06CalculatedFieldSchema } from '../f06_dynamic_fields';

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
