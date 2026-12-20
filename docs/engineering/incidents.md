# Engineering Incident & Root-Cause Catalog

This catalog records concrete defects identified during the Phase 0 engineering audit of `darksarkar28-boop/documenso`, along with their root causes, exact repository locations, and permanent prevention controls.

---

## INC-001: Volatile In-Memory Adapters in Production API Routes

- **Severity**: Critical (Data Loss & Multi-Instance Corruption)
- **Discovery Phase**: Phase 0 Audit
- **Affected Surface**: Production API route adapters and feature repositories bypassing `packages/prisma/schema.prisma` and `packages/prisma/migrations/`
- **Symptom**: Feature endpoints stored domain state in process-local `Map` or module-level arrays instead of PostgreSQL via Prisma. Any server restart, cold start, or horizontal scale-out wiped or diverged state.
- **Root Cause**: Rapid prototyping stubs were wired directly into API handlers without creating Prisma schema models, SQL migrations, or transactional Prisma repositories.
- **Permanent Prevention Controls**:
  1. Layer 1 of `docs/engineering/verification.md` mandates real Prisma models in `packages/prisma/schema.prisma` plus SQL migrations under `packages/prisma/migrations/`.
  2. `npx prisma validate --schema=packages/prisma/schema.prisma` runs in `.github/workflows/documenso-verification-gate.yml`.
  3. PR template (`/.github/pull_request_template.md`) requires explicit acceptance evidence linking schema/migration files for every persistence-layer change.

## INC-002: Spoofable Identity & Role Headers Trusted in API Handlers

- **Severity**: Critical (Authentication Bypass & Horizontal/Vertical Privilege Escalation)
- **Discovery Phase**: Phase 0 Audit
- **Affected Surface**: API route handlers reading raw `x-tenant-id`, `x-actor-id`, `x-actor-roles`, or `x-actor-permissions` headers directly from incoming HTTP requests.
- **Symptom**: Any caller could forge tenant scope or elevate to `admin` privileges simply by supplying arbitrary identity/role HTTP headers.
- **Root Cause**: Lack of a centralized server-side authentication and tenant-binding guard backed by PostgreSQL `ApiToken` hashes, verified session memberships, or HMAC-signed bearer tokens.
- **Permanent Prevention Controls**:
  1. Centralized guard implemented in `core/prod-foundation/prod_auth_guard.ts` (lines 219–349) and wired in `apps/remix/server/api/prod-auth-guard.ts`. It validates `node:crypto` SHA-512/SHA-256 `ApiToken` hashes, DB session memberships, or `timingSafeEqual`-verified `v1.` HMAC-SHA256 bearer tokens, and rejects `x-tenant-id` mismatches with `403 TENANT_HEADER_MISMATCH` (lines 309–317).
  2. Static diff enforcement in `scripts/ci/verify-pr-evidence.mjs` (lines 78, 119–121) blocks any added read of `x-actor-roles` or `x-actor-permissions` in API handlers (`/api/`, `route.ts`, `router.ts`).
  3. `CODEOWNERS` requires `@darksarkar28-boop` review for any change to `core/prod-foundation/` or `apps/remix/server/api/prod-auth-guard.ts`.

## INC-003: Unmounted or Missing Interactive CRUD UI Pages

- **Severity**: High (Incomplete User-Facing Delivery)
- **Discovery Phase**: Phase 0 Audit
- **Affected Surface**: `apps/remix/app/routes/_authenticated+/`
- **Symptom**: Backend APIs or isolated React components existed without mounted, navigable React Router CRUD routes under `apps/remix/app/routes/_authenticated+/`, leaving features unreachable or read-only in the live application.
- **Root Cause**: Feature PRs stopped at backend handlers or unit tests without completing end-to-end UI mounting and interactive CRUD verification.
- **Permanent Prevention Controls**:
  1. Layer 4 of `docs/engineering/verification.md` requires mounted interactive React Router CRUD pages under `apps/remix/app/routes/_authenticated+/` wired to real endpoints.
  2. `.github/pull_request_template.md` enforces an 8-item checklist including Layer 4 UI verification and keeps incomplete PRs in Draft.

## INC-004: `pull_request_target` Trigger in `.github/workflows/pr-labeler.yml`

- **Severity**: High (CI Privilege-Escalation Surface)
- **Discovery Phase**: Phase 0 Audit
- **Exact File & Line Reference**: `.github/workflows/pr-labeler.yml` line 4 (`- pull_request_target`) with `pull-requests: write` permission (lines 13–15) and `github.repository == 'documenso/documenso'` guard (line 12).
- **Symptom**: `pull_request_target` executes in the context of the base repository with access to write tokens/secrets. While currently constrained to `actions/labeler@v6` without checking out untrusted PR head code, any future step added to this workflow that checks out or executes PR head code would create a critical secret-exfiltration and repository-takeover vector.
- **Root Cause**: Upstream workflow inherited `pull_request_target` for fork PR labeling.
- **Permanent Prevention Controls**:
  1. All new verification workflows (`.github/workflows/documenso-verification-gate.yml`) must use standard `pull_request` triggers with least-privilege `contents: read` permissions—never `pull_request_target` on untrusted code.
  2. `.github/workflows/` is protected in `CODEOWNERS` (`@darksarkar28-boop`), preventing unreviewed modifications to `pr-labeler.yml` or any workflow file.

## INC-005: Non-Cryptographic Hashes, Hardcoded Secrets, and CI/Test Bypasses

- **Severity**: High (Cryptographic Weakness & Silent Verification Bypass)
- **Discovery Phase**: Phase 0 Audit
- **Affected Surface**: Application source modules, test suites, and `.github/workflows/*.yml`
- **Symptom**:
  - Placeholder non-cryptographic hashes (FNV-1a constants `2166136261` / `16777619` or `md5`) used where cryptographic digests were required.
  - Hardcoded fallback signing secrets allowed authentication/signing paths to run without real server secret entropy.
  - Workflow steps using `continue-on-error: true` or tests using `.skip()` / `.only()` masked failures while reporting green CI.
- **Root Cause**: Absence of automated diff-level security/quality gates and JSON test-report verification in CI.
- **Permanent Prevention Controls**:
  1. `core/prod-foundation/prod_auth_guard.ts` (lines 229–238) fails closed with `500 MISCONFIGURED_SECRET` if the server signing secret is missing or below 16 characters, and uses `node:crypto` SHA-256/SHA-512/HMAC-SHA256 + `timingSafeEqual` (lines 1, 97–147).
  2. `scripts/ci/verify-pr-evidence.mjs` blocks:
     - `continue-on-error: true` in `.github/workflows/` (lines 80, 103–105).
     - `it.skip`, `test.skip`, `describe.skip`, and `.only` in diffs (lines 76, 111–113).
     - `fnv1a`, `2166136261`, `16777619`, and `createHash('md5')` in non-test source diffs (lines 79, 123–125).
     - Any Vitest JSON report with zero tests, failed tests, or skipped/pending/todo tests (lines 129–160).
