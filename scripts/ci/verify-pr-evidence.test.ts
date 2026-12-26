import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const tempDir = mkdtempSync(path.join(tmpdir(), 'documenso-pr-evidence-'));
const scriptPath = path.resolve(process.cwd(), 'scripts/ci/verify-pr-evidence.mjs');

const runGate = (args: string[]) => {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: 'utf8',
  });
};

const VALID_PR_BODY = `# Production Batch

Part of #1 (R33-F01..R33-F05)

## Acceptance Evidence
| Feature | Route | Tests |
| --- | --- | --- |
| R33-F01 | /api/v2/documenso/multi-provider-eidas-qes-aadhaar-esign | 100% pass |

## Before-Fix / Negative-Case Proof
Reproduced 401 on spoofed x-actor-roles header and 409 on stale expectedVersion before wiring prod_auth_guard.ts.

## Verification Commands & Results
- Biome check: 0 errors, 0 warnings
- Vitest JSON report: 100% passed, 0 failed, 0 skipped

## Checklist
- [x] Real Prisma models & SQL migration
- [x] Real node:crypto (no FNV-1a/MD5)
- [x] Fail-closed server-side auth guard
- [x] Dedicated Zod routes & roadmap aliases
- [x] Mounted interactive CRUD UI page
- [x] Positive & negative regression tests
- [x] Biome + strict tsc 0 errors
- [x] Tracker reference uses Part of #1 (no auto-close keyword)
`;

describe('scripts/ci/verify-pr-evidence.mjs', () => {
  afterAll(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('passes on valid PR body, clean diff, and 100% passing JSON test report', () => {
    const bodyFile = path.join(tempDir, 'valid-pr.md');
    const diffFile = path.join(tempDir, 'valid.diff');
    const reportFile = path.join(tempDir, 'valid-report.json');

    writeFileSync(bodyFile, VALID_PR_BODY, 'utf8');
    writeFileSync(
      diffFile,
      [
        '+++ b/core/prod-batch-1/service.ts',
        '+import { createHash } from "node:crypto";',
        '+export const hashDigest = (v: string) => createHash("sha256").update(v).digest("hex");',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      reportFile,
      JSON.stringify({
        success: true,
        numTotalTests: 12,
        numPassedTests: 12,
        numFailedTests: 0,
        numPendingTests: 0,
        numTodoTests: 0,
      }),
      'utf8',
    );

    const res = runGate(['--pr-body', bodyFile, '--diff', diffFile, '--test-report', reportFile]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('PR EVIDENCE GATE PASSED');
  });

  it('fails closed on auto-closing master tracker Issue #1 or unchecked checklist', () => {
    const bodyFile = path.join(tempDir, 'bad-pr.md');
    writeFileSync(
      bodyFile,
      VALID_PR_BODY.replace('Part of #1', 'Closes #1').replace('- [x] Real Prisma', '- [ ] Real Prisma'),
      'utf8',
    );

    const res = runGate(['--pr-body', bodyFile]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('Forbidden auto-close keyword on master tracker Issue #1');
    expect(res.stderr).toContain('unchecked checklist item');
  });

  it('fails closed on skipped tests, TODOs, spoofable headers, weak hashes, and continue-on-error', () => {
    const diffFile = path.join(tempDir, 'bad.diff');
    writeFileSync(
      diffFile,
      [
        '+++ b/.github/workflows/ci.yml',
        '+    continue-on-error: true',
        '+++ b/apps/remix/server/api/bad/route.ts',
        '+const roles = c.req.header("x-actor-roles");',
        '+// TODO: fix auth later',
        '+const hash = createHash("md5").update("x").digest("hex");',
        '+++ b/core/bad.test.ts',
        '+it.skip("broken test", () => {});',
      ].join('\n'),
      'utf8',
    );

    const res = runGate(['--diff', diffFile]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('continue-on-error: true');
    expect(res.stderr).toContain('spoofable identity/role header');
    expect(res.stderr).toContain('unresolved TODO/FIXME');
    expect(res.stderr).toContain('non-cryptographic/weak hash');
    expect(res.stderr).toContain('skipped/focused test');
  });

  it('fails closed on empty, failing, or skipped JSON test reports', () => {
    const emptyFile = path.join(tempDir, 'empty-report.json');
    const skippedFile = path.join(tempDir, 'skipped-report.json');
    writeFileSync(emptyFile, JSON.stringify({ success: true, numTotalTests: 0, numPassedTests: 0 }), 'utf8');
    writeFileSync(
      skippedFile,
      JSON.stringify({ success: true, numTotalTests: 5, numPassedTests: 4, numFailedTests: 0, numPendingTests: 1 }),
      'utf8',
    );

    expect(runGate(['--test-report', emptyFile]).status).toBe(1);
    expect(runGate(['--test-report', skippedFile]).status).toBe(1);
  });
});
