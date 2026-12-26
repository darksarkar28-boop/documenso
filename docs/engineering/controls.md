# Engineering Controls & Governance Inventory

This document catalogs all in-repo enforcement controls and host-side GitHub activation scripts protecting `darksarkar28-boop/documenso`.

## In-Repo Controls

| Control | Path | Enforcement Scope |
| --- | --- | --- |
| **CI Verification Gate** | `.github/workflows/documenso-verification-gate.yml` | Runs required status check `"Documenso Verification Gate"` on `pull_request` and `push` to `main`: Biome lint, strict TypeScript check, Prisma schema validation, Vitest JSON test run, and PR evidence gate. Uses least-privilege permissions and zero `continue-on-error: true`. |
| **PR Evidence & Diff Validator** | `scripts/ci/verify-pr-evidence.mjs` | Enforces required PR body sections, >= 8 checked checklist items (0 unchecked), non-empty before-fix/negative-case proof, master tracker safety (`#1`/`#2` cannot be auto-closed), diff bans (`continue-on-error: true`, `.skip`/`.only`, unresolved `TODO`/`FIXME`, spoofable `x-actor-roles`/`x-actor-permissions`, weak FNV-1a/MD5 hashes), and 100% Vitest JSON pass rate. |
| **Centralized Auth & Tenant Guard** | `core/prod-foundation/prod_auth_guard.ts` & `apps/remix/server/api/prod-auth-guard.ts` | Server-side authentication via SHA-512/SHA-256 `ApiToken` lookup, DB session cookie membership, or `timingSafeEqual`-verified `v1.` HMAC-SHA256 bearer token. Enforces minimum secret entropy (`500 MISCONFIGURED_SECRET`), tenant binding (`403 TENANT_HEADER_MISMATCH` / `403 TENANT_MISMATCH`), role rank (`403 FORBIDDEN_ROLE`), and `Cache-Control: no-store`. |
| **Code Ownership Rules** | `CODEOWNERS` | Requires `@darksarkar28-boop` review for `.github/workflows/`, `scripts/ci/`, `ci/`, `docs/engineering/`, `core/prod-foundation/`, `apps/remix/server/api/prod-auth-guard.ts`, `AGENTS.md`, and `CONTRIBUTING.md`. |
| **Pull Request Template** | `.github/pull_request_template.md` | Standardizes PR descriptions with Summary, Tracker Reference (`Part of #1` / `Part of #2`), Acceptance Evidence table, Before-Fix / Negative-Case Proof, Verification Commands & Results, and the 8-item mandatory checklist. |
| **Verification Standard & Incident Catalog** | `docs/engineering/verification.md` & `docs/engineering/incidents.md` | Canonical reference for exact verification commands, 4-layer 100% completion bar, and permanent regression controls for Phase 0 audit findings (`INC-001` through `INC-005`). |

## Host-Side GitHub Activation Commands

In-repo files cannot self-apply GitHub repository rulesets or create repository issues. After merging Phase 0 to `main`, run the following idempotent host-side scripts with an authenticated `gh` CLI (`repo` / `admin:repo_hook` permissions on `darksarkar28-boop/documenso`):

### 1. Apply `main` Branch Ruleset

Applies `ci/main-rules.json` (PR review, CODEOWNERS review, linear history, no force-push/deletion, and required status check `"Documenso Verification Gate"`) to `refs/heads/main`:

```bash
bash ci/protect-main.sh
```

### 2. Install or Update the Standing Governance Guide Issue

Creates (or updates in place) the standing contributor governance issue from `ci/standing-guide-issue.md`:

```bash
bash ci/install-standing-guide.sh
```

## Verification of Active Controls

Confirm the GitHub ruleset and standing issue are live:

```bash
gh api repos/darksarkar28-boop/documenso/rulesets
gh issue list --repo darksarkar28-boop/documenso --search "Standing Engineering & Verification Governance Guide"
```
