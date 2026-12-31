import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

// Inspect the real Turbo task graph without starting servers, building, or
// passing any deployment secrets into the child process.
const source = readFileSync('apps/remix/server/router.ts', 'utf8');
const tenantKeys = Array.from(source.matchAll(/createLive(F\d{2})Route\(\)/g), ([, code]) => {
  return `DOCUMENSO_PROD_TENANTS_R33_${code}`;
});
assert.ok(tenantKeys.length > 0, 'Expected at least one mounted Studio feature');

const serverKeys = [
  ...tenantKeys,
  'DOCUMENSO_EMBED_SIGNING_KEY',
  'DOCUMENSO_R38_FIELDS_URL',
  'DOCUMENSO_R38_FIELDS_TOKEN',
  'DOCUMENSO_SPICEDB_ORIGIN',
  'DOCUMENSO_SPICEDB_TOKEN',
  'DOCUMENSO_STUDIO_OTLP_ORIGIN',
  'DOCUMENSO_SPICEDB_ORIGIN',
  'DOCUMENSO_SPICEDB_TOKEN',
  'DOCUMENSO_STUDIO_OTLP_ORIGIN',
  'DOCUMENSO_R07_ALERT_URL',
  'DOCUMENSO_R07_ALERT_TOKEN',
  'DOCUMENSO_WEBHOOK_ORIGINS',
  'DOCUMENSO_CLOUDEVENT_DELIVERY',
  'DOCUMENSO_CLOUDEVENT_QUEUE_SECRET',
  'DOCUMENSO_CLOUDEVENT_ROUTES',
  'DOCUMENSO_CI_VERIFICATION_KEY',
  'DOCUMENSO_BACKUP_BUCKET',
  'DOCUMENSO_BACKUP_OWNER',
  'DOCUMENSO_BACKUP_REGION',
  'DOCUMENSO_BACKUP_KMS_KEY_ARN',
  'DOCUMENSO_BENCHMARK_CACHE_KEY',
  'DOCUMENSO_BENCHMARK_REDIS_URL',
];
const workerKey = 'DOCUMENSO_CLOUDEVENT_KEY_worker_only';
const variables = Object.fromEntries([...serverKeys, workerKey].map((key) => [key, 'fixture']));
const result = JSON.parse(
  execFileSync('turbo', ['run', 'dev', 'start', '--filter=@documenso/remix', '--dry=json'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TURBO_TELEMETRY_DISABLED: '1', ...variables },
    maxBuffer: 16 * 1024 * 1024,
  }),
);
const keys = (group) =>
  new Set(
    [...(group.configured ?? []), ...(group.passthrough ?? []), ...(group.inferred ?? [])].map((v) => v.split('=')[0]),
  );
const globalNames = keys(result.globalCacheInputs.environmentVariables);
for (const key of [...serverKeys, workerKey]) {
  assert.ok(!globalNames.has(key), `${key} must stay out of the global task environment`);
}
for (const name of ['dev', 'start']) {
  const task = result.tasks.find(({ taskId }) => taskId === `@documenso/remix#${name}`);
  assert.equal(task?.envMode, 'strict');
  assert.equal(task.resolvedTaskDefinition.persistent, true);
  assert.equal(task.resolvedTaskDefinition.cache, false);
  const names = keys(task.environmentVariables);
  for (const key of serverKeys) {
    assert.ok(names.has(key), `Missing ${key} for Remix ${name}`);
  }
  assert.ok(!names.has(workerKey), 'Delivery signing keys belong to the worker');
}
console.log(`Verified Remix dev and start for ${tenantKeys.length} Studio mounts with worker credentials excluded`);
