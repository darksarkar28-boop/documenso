import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export default defineConfig({
  root: repoRoot,
  test: {
    environment: 'node',
    include: [
      'scripts/ci/verify-pr-evidence.test.ts',
      'core/prod-foundation/**/*.test.ts',
      'core/prod-batch-1/**/*.test.ts',
      'core/prod-batch-2/**/*.test.ts',
      'core/prod-batch-3/**/*.test.ts',
      'core/prod-batch-4/**/*.test.ts',
      'core/prod-batch-5/**/*.test.ts',
      'core/prod-batch-6/**/*.test.ts',
      'core/prod-batch-7/**/*.test.ts',
      'core/prod-batch-8/**/*.test.ts',
      'core/prod-batch-9/**/*.test.ts',
      'core/prod-batch-10/**/*.test.ts',
      'core/prod-batch-11/**/*.test.ts',
      'core/prod-batch-12/**/*.test.ts',
      'core/prod-batch-13/**/*.test.ts',
      'core/prod-batch-14/**/*.test.ts',
      'core/prod-batch-15/**/*.test.ts',
      'core/prod-batch-16/**/*.test.ts',
    ],
  },
});
