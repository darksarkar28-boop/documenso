# Engineering Verification & 4-Layer Completion Standard

This document defines the mandatory local and CI verification commands, 4-layer completion bar, tracker safety rules, and evidence requirements for `darksarkar28-boop/documenso`.

## Exact Local & CI Verification Commands

Run every command from the repository root (`/tmp/documenso-prod` or your local clone) before marking a PR ready for review.

### 1. Formatting & Lint (Biome)

```bash
npx biome check .
```

### 2. Strict TypeScript Typecheck

```bash
npx tsc --noEmit --strict --verbatimModuleSyntax
```

For targeted package or foundation checks:

```bash
npx tsc --noEmit --strict --verbatimModuleSyntax -p tsconfig.json
```

### 3. Prisma Schema Validation

```bash
npx prisma validate --schema=packages/prisma/schema.prisma
```

When schema models or migrations change, also regenerate the client and verify migrations apply cleanly:

```bash
npm run prisma:generate
npm run prisma:migrate-deploy
```

### 4. Automated Test Suite with JSON Report (Vitest)

```bash
npx vitest run --reporter=json --outputFile=vitest-report.json
```

All tests must achieve a **100% pass rate** (`numTotalTests > 0`, `numFailedTests === 0`, `numPendingTests === 0`, `numTodoTests === 0`, `success === true`). Using `.skip()`, `.only()`, or `continue-on-error: true` is forbidden.

### 5. PR Evidence Gate (`verify-pr-evidence.mjs`)

Generate the branch diff against `main`, save the PR body to a file, and run the automated evidence gate:

```bash
git diff origin/main...HEAD > pr.diff
node scripts/ci/verify-pr-evidence.mjs \
  --pr-body pr-body.md \
  --diff pr.diff \
  --test-report vitest-report.json
```

The gate fails closed if any of the following occur:
- Missing required PR body sections (`## Acceptance Evidence`, `## Before-Fix / Negative-Case Proof`, `## Verification Commands & Results`, `## Checklist`).
- Fewer than 8 checked checklist items (`- [x]`) or any unchecked item (`- [ ]`).
- Empty or stubbed before-fix / negative-case proof (< 20 characters).
- Forbidden auto-close keywords targeting master trackers (`#1` or `#2`).
- Diff introduces `continue-on-error: true` in `.github/workflows/`, skipped/focused tests (`it.skip`, `test.skip`, `describe.skip`, `.only`), unresolved `TODO`/`FIXME` in non-test source files, spoofable identity/role headers (`x-actor-roles`, `x-actor-permissions`) in API handlers, or weak/non-cryptographic hashes (`fnv1a`, `2166136261`, `16777619`, `createHash('md5')`).
- Test report JSON is invalid, has zero tests, has failed/pending/todo tests, or fails to reach 100% pass rate.

## 4-Layer 100% Completion Checklist

Every production feature or subsystem must satisfy all four layers before a PR leaves Draft status.

### Layer 1 — Persistence & Schema (Prisma + SQL Migrations)
- Real relational models in `packages/prisma/schema.prisma` with corresponding SQL migrations under `packages/prisma/migrations/`.
- Proper primary keys, foreign keys, tenant-scoped composite indexes, and uniqueness constraints.
- Zero volatile in-memory `Map`, `Set`, or module-level array adapters backing production API routes.

### Layer 2 — Domain Engine, Cryptography & Invariants
- Cryptographic operations use Node.js built-in `node:crypto` (`createHash('sha256' | 'sha512')`, `createHmac('sha256', ...)`, `timingSafeEqual`, `randomBytes`, authenticated encryption where needed). No FNV-1a, MD5, or hardcoded signing secrets.
- Strict tenant isolation enforced on every read, write, list, and delete query.
- Optimistic concurrency control (versioned CAS / `updateMany` with `version` guard) on mutable aggregate roots.
- Immutable append-only usage/audit ledgers for billable or compliance-sensitive events.
- Explicit DAG cycle detection on workflow, approval, or dependency graphs before persistence.
- Standardized event emission via CloudEvents envelopes and Server-Sent Events (SSE) streams where real-time updates apply.

### Layer 3 — Authentication, Authorization & API Surface
- Every production API endpoint authenticates through the centralized server-side DB `ApiToken`, session cookie, or signed HMAC bearer guard in `core/prod-foundation/prod_auth_guard.ts` (wired via `apps/remix/server/api/prod-auth-guard.ts`).
- Raw client headers (`x-tenant-id`, `x-actor-id`, `x-actor-roles`, `x-actor-permissions`) are never trusted as identity or privilege sources; any `x-tenant-id` mismatch against the authenticated principal returns `403 TENANT_HEADER_MISMATCH`.
- Dedicated Zod-validated request/response schemas and route handlers with explicit HTTP status codes and `Cache-Control: no-store` on auth responses.
- Stable slug aliases and backwards-compatible route bindings where public or team-scoped URLs are exposed.

### Layer 4 — Interactive UI & End-to-End Verification
- Mounted, interactive React Router CRUD UI routes under `apps/remix/app/routes/_authenticated+/` wired to live backend endpoints (no dead links, mock stubs, or unmounted orphan components).
- Positive tests verifying full create/read/update/delete lifecycles and domain invariants.
- Negative tests verifying unauthenticated access (`401`), cross-tenant access (`403`), insufficient role (`403`), spoofed header rejection (`403`), stale optimistic-lock version conflicts (`409`), cyclic DAG rejection (`400`/`422`), and invalid Zod payloads (`400`).

## Tracker Safety Rules

Master tracking issues (`#1` and `#2`) coordinate multi-PR delivery waves and must **never** be auto-closed by individual pull requests.

- **Allowed**: `Part of #1`, `Part of #2`, `Refs #1`, `Refs #2`.
- **Forbidden**: `Closes #1`, `Close #1`, `Closed #1`, `Fixes #1`, `Fix #1`, `Fixed #1`, `Resolves #1`, `Resolve #1`, `Resolved #1` (and the same for `#2`).

`scripts/ci/verify-pr-evidence.mjs` enforces this rule automatically on every PR body.

## Mandatory Before-Fix & Negative-Case Proof

Every PR must include concrete, reproducible proof in `## Before-Fix / Negative-Case Proof`:
1. **Before-Fix Proof** (for bug fixes and hardening PRs): The exact failing command, test output, or reproduction payload observed before the patch.
2. **Negative-Case Proof** (for all PRs): Exact test cases and commands demonstrating that unauthorized callers, cross-tenant requests, spoofed identity/role headers, malformed inputs, and invariant violations fail safely with the expected status/error code.
