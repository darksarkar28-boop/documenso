#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import process from 'node:process';

const MASTER_TRACKERS = new Set(['1', '2']);

const parseArgs = (argv) => {
  const args = {
    prBody: null,
    diff: null,
    testReport: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = argv[i + 1];

    if (flag === '--pr-body' && next) {
      args.prBody = next;
      i += 1;
    } else if (flag === '--diff' && next) {
      args.diff = next;
      i += 1;
    } else if (flag === '--test-report' && next) {
      args.testReport = next;
      i += 1;
    }
  }

  return args;
};

const validatePrBody = (content, failures) => {
  const requiredSections = [
    '## Acceptance Evidence',
    '## Before-Fix / Negative-Case Proof',
    '## Verification Commands & Results',
    '## Checklist',
  ];

  for (const section of requiredSections) {
    if (!content.includes(section)) {
      failures.push(`PR body missing required section: ${section}`);
    }
  }

  const uncheckedMatches = content.match(/^\s*-\s*\[\s\]\s+.+$/gm);
  if (uncheckedMatches && uncheckedMatches.length > 0) {
    failures.push(`PR body has ${uncheckedMatches.length} unchecked checklist item(s)`);
  }

  const checkedMatches = content.match(/^\s*-\s*\[[xX]\]\s+.+$/gm);
  if (!checkedMatches || checkedMatches.length < 8) {
    failures.push(
      `PR body must have at least 8 checked checklist items (found ${checkedMatches ? checkedMatches.length : 0})`,
    );
  }

  const autoCloseRegex = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)\b/gi;
  let match = autoCloseRegex.exec(content);
  while (match !== null) {
    if (MASTER_TRACKERS.has(match[1])) {
      failures.push(
        `Forbidden auto-close keyword on master tracker Issue #${match[1]}: "${match[0]}" (use "Part of #${match[1]}")`,
      );
    }
    match = autoCloseRegex.exec(content);
  }

  const negProofMatch = content.match(/## Before-Fix \/ Negative-Case Proof([\s\S]*?)(?:\n## |$)/);
  if (!negProofMatch || negProofMatch[1].trim().length < 20) {
    failures.push('PR body negative-case / before-fix proof section is empty or too short');
  }
};

const validateDiff = (content, failures) => {
  const lines = content.split(/\r?\n/);
  let currentFile = '';

  const forbiddenSkipRegex = /\b(?:it|test|describe)\.(?:skip|only)\s*\(/;
  const todoRegex = /\b(?:TODO|FIXME)\b/;
  const spoofHeaderRegex = /['"`]x-(?:actor-roles|actor-permissions)['"`]/i;
  const weakHashRegex = /(?:\bfnv1a\b|\b2166136261\b|\b16777619\b|createHash\s*\(\s*['"`]md5['"`]\s*\))/i;
  const continueOnErrorRegex = /^\+\s*continue-on-error\s*:\s*true\b/;

  for (const line of lines) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim();
      continue;
    }

    if (!line.startsWith('+') || line.startsWith('+++')) {
      continue;
    }

    const added = line.slice(1);
    const isValidatorSelf =
      currentFile.endsWith('verify-pr-evidence.mjs') || currentFile.endsWith('verify-pr-evidence.test.ts');
    const isTestFile = /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(currentFile);
    const isDocsFile = /\.(?:md|mdx)$/.test(currentFile) || currentFile.startsWith('docs/');
    const isWorkflowFile = currentFile.startsWith('.github/workflows/');
    const isApiHandler =
      !isTestFile &&
      !isDocsFile &&
      !isValidatorSelf &&
      (currentFile.includes('/api/') || currentFile.includes('route.ts') || currentFile.includes('router.ts'));

    if (isWorkflowFile && continueOnErrorRegex.test(line)) {
      failures.push(`Workflow ${currentFile} adds forbidden "continue-on-error: true"`);
    }

    if (isValidatorSelf || isDocsFile) {
      continue;
    }

    if (forbiddenSkipRegex.test(added)) {
      failures.push(`Diff in ${currentFile} introduces skipped/focused test: ${added.trim()}`);
    }

    if (!isTestFile && todoRegex.test(added)) {
      failures.push(`Diff in ${currentFile} introduces unresolved TODO/FIXME: ${added.trim()}`);
    }

    if (isApiHandler && spoofHeaderRegex.test(added)) {
      failures.push(`API handler ${currentFile} reads spoofable identity/role header: ${added.trim()}`);
    }

    if (!isTestFile && weakHashRegex.test(added)) {
      failures.push(`Source file ${currentFile} uses forbidden non-cryptographic/weak hash: ${added.trim()}`);
    }
  }
};

const validateTestReport = (content, failures) => {
  let report;
  try {
    report = JSON.parse(content);
  } catch (err) {
    failures.push(`Invalid JSON test report: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }

  const total = Number(report.numTotalTests ?? report.total ?? 0);
  const passed = Number(report.numPassedTests ?? report.passed ?? 0);
  const failed = Number(report.numFailedTests ?? report.failed ?? 0);
  const pending = Number(report.numPendingTests ?? report.skipped ?? 0);
  const todo = Number(report.numTodoTests ?? 0);
  const success = report.success === undefined ? failed === 0 && total > 0 : Boolean(report.success);

  if (!Number.isFinite(total) || total <= 0) {
    failures.push(`Test report contains zero tests (numTotalTests=${total})`);
  }

  if (failed > 0) {
    failures.push(`Test report contains ${failed} failed test(s)`);
  }

  if (pending > 0 || todo > 0) {
    failures.push(`Test report contains skipped/pending/todo tests (pending=${pending}, todo=${todo})`);
  }

  if (!success || passed !== total) {
    failures.push(`Test report did not achieve 100% pass rate (passed=${passed}, total=${total}, success=${success})`);
  }
};

const main = () => {
  const args = parseArgs(process.argv.slice(2));
  const failures = [];

  if (!args.prBody && !args.diff && !args.testReport) {
    console.error('Usage: verify-pr-evidence.mjs [--pr-body <file>] [--diff <file>] [--test-report <file>]');
    process.exit(1);
  }

  if (args.prBody) {
    validatePrBody(readFileSync(args.prBody, 'utf8'), failures);
  }

  if (args.diff) {
    validateDiff(readFileSync(args.diff, 'utf8'), failures);
  }

  if (args.testReport) {
    validateTestReport(readFileSync(args.testReport, 'utf8'), failures);
  }

  if (failures.length > 0) {
    console.error('PR EVIDENCE GATE FAILED:');
    for (const failure of failures) {
      console.error(` - ${failure}`);
    }
    process.exit(1);
  }

  console.log('PR EVIDENCE GATE PASSED');
};

main();
