import { expect, it } from 'vitest';
import { verifyFeatureCoverage } from './studio-coverage';

const counts = (lines: number, statements: number, total = 100) => ({
  lines: { covered: lines, total },
  statements: { covered: statements, total },
});

it('uses weighted counts within a feature and accepts exactly 85 percent', () => {
  const reports = new Map([
    ['api.ts', counts(5, 10, 20)],
    ['service.ts', counts(80, 75, 80)],
  ]);
  expect(() => verifyFeatureCoverage('F06', ['api.ts', 'service.ts'], reports)).not.toThrow();
});

it.each([
  [84, 100, 'lines'],
  [100, 84, 'statements'],
] as const)('rejects an under-covered feature even when another feature would lift the aggregate', (lines, statements, metric) => {
  const reports = new Map([
    ['weak.ts', counts(lines, statements)],
    ['other.ts', counts(100, 100)],
  ]);
  expect(() => verifyFeatureCoverage('F09', ['weak.ts'], reports)).toThrow(`F09 ${metric} coverage below 85%`);
});

it('rejects absent, empty and inconsistent coverage instead of dropping a source', () => {
  const reports = new Map([
    ['covered.ts', counts(100, 100)],
    ['empty.ts', counts(0, 0, 0)],
    ['invalid.ts', counts(101, 100)],
  ]);
  expect(() => verifyFeatureCoverage('F13', ['covered.ts', 'missing.ts'], reports)).toThrow('missing.ts');
  expect(() => verifyFeatureCoverage('F13', ['empty.ts'], reports)).toThrow('below 85%');
  expect(() => verifyFeatureCoverage('F13', ['invalid.ts'], reports)).toThrow('invalid.ts');
});
