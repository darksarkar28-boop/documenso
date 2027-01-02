import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const feature = (batch: number, code: string) => [
  `core/prod-batch-${batch}/${code}_*.ts`,
  `apps/remix/server/api/prod-batch-${batch}/${code}-*.ts`,
];

const groups = {
  F04: feature(1, 'f04'),
  F06: feature(2, 'f06'),
  F09: [...feature(2, 'f09'), 'auth/rebac/**/*.ts'],
  F11: feature(3, 'f11'),
  F13: feature(3, 'f13'),
  F15: feature(3, 'f15'),
  F17: [...feature(4, 'f17'), 'db/storage/**/*.ts'],
};

type Metric = { total: number; covered: number };
type Coverage = { lines: Metric; statements: Metric };

export const verifyFeatureCoverage = (id: string, files: string[], reports: Map<string, Coverage>) => {
  const metrics = ['lines', 'statements'] as const;
  for (const metric of metrics) {
    let covered = 0;
    let total = 0;
    for (const file of files) {
      const count = reports.get(file)?.[metric];
      if (
        !count ||
        !Number.isSafeInteger(count.total) ||
        !Number.isSafeInteger(count.covered) ||
        count.covered < 0 ||
        count.covered > count.total
      ) {
        throw new Error(`${id} missing or invalid ${metric} coverage for ${file}`);
      }
      covered += count.covered;
      total += count.total;
    }
    if (!total || covered * 100 < total * 85) {
      throw new Error(`${id} ${metric} coverage below 85% (${covered}/${total})`);
    }
    console.log(`${id} ${metric}: ${covered}/${total} (${((100 * covered) / total).toFixed(2)}%)`);
  }
};

const run = (directory: string) => {
  const root = resolve(directory);
  const { createCoverageMap } = createRequire(join(root, 'package.json'))('istanbul-lib-coverage');
  const combined = createCoverageMap({});
  const measure = (suite: string, patterns: string[], tests: string[]) => {
    const output = join(root, suite);
    execFileSync(
      'node_modules/.bin/vitest',
      [
        'run',
        '--silent',
        '--no-file-parallelism',
        '--coverage.enabled',
        '--coverage.provider=v8',
        '--coverage.reporter=json',
        '--coverage.reporter=text',
        '--coverage.reporter=json-summary',
        `--coverage.reportsDirectory=${output}`,
        ...patterns.map((pattern) => `--coverage.include=${pattern}`),
        ...tests,
      ],
      { stdio: 'inherit' },
    );
    combined.merge(JSON.parse(readFileSync(join(output, 'coverage-final.json'), 'utf8')));
  };

  measure('foundation', Object.values(groups).flat(), ['--config', 'core/prod-foundation/vitest.config.ts']);
  measure('quality', groups.F15, [
    '--config',
    'packages/lib/vitest.config.ts',
    'scripts/ci/studio-quality.test.ts',
    'scripts/ci/studio-coverage.test.ts',
  ]);

  const reports = new Map<string, Coverage>();
  for (const file of combined.files()) {
    reports.set(resolve(file), combined.fileCoverageFor(file).toSummary().toJSON());
  }
  for (const [id, patterns] of Object.entries(groups)) {
    const files = patterns.flatMap((pattern) => {
      const matches = execFileSync('git', ['ls-files', '-z', '--', `:(glob)${pattern}`], { encoding: 'utf8' })
        .split('\0')
        .filter(Boolean);
      if (!matches.length) {
        throw new Error(`Missing ${id} sources for ${pattern}`);
      }
      return matches.map((file) => resolve(file));
    });
    verifyFeatureCoverage(id, files, reports);
  }
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv[2]);
}
