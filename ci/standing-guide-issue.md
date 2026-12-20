# Standing Engineering & Verification Governance Guide

This standing issue is the single source of truth for contributors and coding agents working on `darksarkar28-boop/documenso`.

## 1. 4-Layer 100% Completion Standard

Every production feature PR must complete all four layers before moving out of **Draft**:

1. **Layer 1 — Persistence**: Real Prisma schema models (`packages/prisma/schema.prisma`) and SQL migrations (`packages/prisma/migrations/`). Zero volatile in-memory `Map`/array adapters in production API routes.
2. **Layer 2 — Domain & Security Invariants**: Real `node:crypto` primitives (SHA-256/SHA-512, HMAC-SHA256, `timingSafeEqual`), strict tenant isolation, optimistic locking, immutable usage ledgers, DAG cycle checks, and CloudEvents/SSE delivery. Zero FNV-1a/MD5 hashes or hardcoded signing secrets.
3. **Layer 3 — Authenticated API Surface**: Server-side DB `ApiToken`, session cookie, or verified HMAC bearer auth via `core/prod-foundation/prod_auth_guard.ts` / `apps/remix/server/api/prod-auth-guard.ts`, dedicated Zod-validated routes, and slug aliases. Never trust spoofable `x-tenant-id`, `x-actor-id`, `x-actor-roles`, or `x-actor-permissions` headers.
4. **Layer 4 — Mounted Interactive UI & Tests**: Mounted interactive React Router CRUD UI under `apps/remix/app/routes/_authenticated+/` plus positive and negative automated tests.

## 2. Mandatory Local & CI Verification Commands

```bash
npx biome check .
npx tsc --noEmit --strict --verbatimModuleSyntax
npx prisma validate --schema=packages/prisma/schema.prisma
npx vitest run --reporter=json --outputFile=vitest-report.json
git diff origin/main...HEAD > pr.diff
node scripts/ci/verify-pr-evidence.mjs --pr-body pr-body.md --diff pr.diff --test-report vitest-report.json
```

All tests must pass 100% (`0` failed, `0` skipped/pending/todo). Never add `continue-on-error: true` to workflows or `.skip()`/`.only()` to tests.

## 3. Master Tracker Safety

- Reference master trackers `#1` and `#2` **only** with `Part of #1` or `Part of #2`.
- **Never** write `Closes #1`, `Fixes #1`, `Resolves #1`, `Closes #2`, `Fixes #2`, or `Resolves #2`.

## 4. Pull Request Evidence & Draft Discipline

- Use `.github/pull_request_template.md` and keep incomplete PRs in **Draft**.
- Include concrete **Before-Fix / Negative-Case Proof** and complete all 8 checklist items before requesting review.
- Required status check on `main`: **`Documenso Verification Gate`**.

## 5. Reference Documentation

- Verification Standard: `docs/engineering/verification.md`
- Phase 0 Incident Catalog: `docs/engineering/incidents.md`
- Controls & Activation Inventory: `docs/engineering/controls.md`
