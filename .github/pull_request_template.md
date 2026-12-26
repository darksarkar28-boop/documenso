## Summary

<!-- Concise summary of what this PR changes and why. Keep incomplete PRs in Draft until all 4 layers and all 8 checklist items are verified. -->

## Tracker Reference

<!-- Use "Part of #1" or "Part of #2" for master trackers. NEVER use "Closes #1", "Fixes #1", "Resolves #1", "Closes #2", "Fixes #2", or "Resolves #2". -->
- Part of #1

## Acceptance Evidence

| Layer / Requirement | Artifact / File Path | Verification Evidence |
| --- | --- | --- |
| Layer 1: Prisma Schema & SQL Migration | `packages/prisma/schema.prisma`, `packages/prisma/migrations/...` | `npx prisma validate` passed |
| Layer 2: Domain Engine & `node:crypto` Invariants | `core/...` | Tenant isolation, CAS lock, ledger/DAG/event tests passed |
| Layer 3: Real DB Auth & Zod API Routes | `apps/remix/server/api/...` | `prod_auth_guard.ts` + Zod route tests passed |
| Layer 4: Mounted Interactive CRUD UI | `apps/remix/app/routes/_authenticated+/...` | Mounted route & UI interaction tests passed |

## Before-Fix / Negative-Case Proof

<!-- Provide concrete reproducible evidence (>= 20 chars):
1. Before-fix failure reproduction (if fixing a defect), AND/OR
2. Negative-case proof showing unauthenticated (401), cross-tenant (403), spoofed-header (403), or invalid-input (400/409/422) requests are rejected. -->

## Verification Commands & Results

```bash
npx biome check .
npx tsc --noEmit --strict --verbatimModuleSyntax
npx prisma validate --schema=packages/prisma/schema.prisma
npx vitest run --reporter=json --outputFile=vitest-report.json
node scripts/ci/verify-pr-evidence.mjs --pr-body pr-body.md --diff pr.diff --test-report vitest-report.json
```

<!-- Paste concise pass/fail summaries and test totals here. -->

## Checklist

<!-- Keep this PR in Draft until ALL 8 items below are genuinely complete and checked `[x]`. -->
- [ ] Layer 1 complete: real Prisma schema models and SQL migrations are committed (no volatile in-memory Map/array production stores).
- [ ] Layer 2 complete: real `node:crypto` primitives, tenant isolation, optimistic locking, immutable ledgers, DAG cycle checks, and CloudEvents/SSE invariants are verified (no FNV-1a/MD5 or hardcoded secrets).
- [ ] Layer 3 complete: API routes enforce server-side DB `ApiToken`/session/HMAC-bearer auth via `prod_auth_guard.ts` with Zod validation (no spoofable `x-actor-roles`/`x-actor-permissions` trust).
- [ ] Layer 4 complete: interactive React Router CRUD UI is mounted in `apps/remix/app/routes/_authenticated+/` and verified end-to-end.
- [ ] Before-fix and/or negative-case proof is documented above with reproducible commands and results.
- [ ] Exact verification commands (`biome check`, `tsc --noEmit --strict --verbatimModuleSyntax`, `prisma validate`, Vitest JSON report) passed 100% with zero skipped/pending/todo tests and zero `continue-on-error: true`.
- [ ] Tracker safety verified: master trackers `#1` and `#2` are referenced only with `Part of #1` / `Part of #2` (never `Closes`/`Fixes`/`Resolves`).
- [ ] PR is ready for review (incomplete work remains in Draft; no unresolved `TODO`/`FIXME` in non-test source files).
