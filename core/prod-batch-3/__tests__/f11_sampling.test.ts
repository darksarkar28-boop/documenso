import { expect, it } from 'vitest';
import { reserveSpan, SPAN_CAPACITY, samplingDivisor } from '../f11_sampling';

it('sheds routine telemetry before failures and attributes losses to the owner of the discarded span', () => {
  expect([0, 499, 500, 899, 900, 1000].map(samplingDivisor)).toEqual([10, 10, 50, 50, 100, 100]);
  const a = { failed: 0 };
  const b = { failed: 0 };
  const queue = Array.from({ length: SPAN_CAPACITY }, (_, i) => ({ important: i !== 4, window: a }));
  const failure = { important: true, window: b };
  expect(reserveSpan(queue, { important: false, window: b })).toBe(false);
  expect([queue.length, a.failed, b.failed]).toEqual([1000, 0, 1]);
  expect(reserveSpan(queue, failure)).toBe(true);
  queue.push(failure);
  expect(queue.every((span) => span.important)).toBe(true);
  expect([queue.length, a.failed, b.failed]).toEqual([1000, 1, 1]);
  expect(reserveSpan(queue, failure)).toBe(false);
  expect([queue.length, a.failed, b.failed]).toEqual([1000, 1, 2]);
});
