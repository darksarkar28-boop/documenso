import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'embedded-host-'));
const build = join(root, 'build');
mkdirSync(build);
execFileSync(
  'node_modules/.bin/tsc',
  [
    '--target',
    'ES2022',
    '--module',
    'ESNext',
    '--moduleResolution',
    'Bundler',
    '--strict',
    '--skipLibCheck',
    '--declaration',
    '--outDir',
    build,
    'sdk/embedded-signing/index.ts',
  ],
  { stdio: 'inherit' },
);
for (const f of ['package.json', 'README.md']) {
  copyFileSync(join('sdk/embedded-signing', f), join(build, f));
}
const [pack] = JSON.parse(
  execFileSync('npm', ['pack', '--offline', '--ignore-scripts', '--json'], { cwd: build, encoding: 'utf8' }),
);
assert.deepEqual(pack.files.map((f) => f.path).sort(), ['README.md', 'index.d.ts', 'index.js', 'package.json']);
const archive = join(build, pack.filename);
writeFileSync(join(root, 'package.json'), '{"private":true}');
execFileSync('npm', ['install', '--ignore-scripts', '--offline', '--no-audit', '--no-fund', archive], {
  cwd: root,
  stdio: 'inherit',
});
execFileSync(
  process.execPath,
  [
    '--input-type=module',
    '-e',
    `import {mountSigningFrame,signingAction} from '@documenso/embedded-signing-host';
if (typeof mountSigningFrame!=='function'||signingAction({action:'document-ready'})!=='document-ready') process.exitCode=1;`,
  ],
  { cwd: root, stdio: 'inherit' },
);
console.info('Verified local package', archive);
