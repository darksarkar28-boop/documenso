# Engineering Verification & 4-Layer Completion Standard

This document defines the mandatory local and CI verification commands, 4-layer completion bar, tracker safety rules, and evidence requirements for `darksarkar28-boop/documenso`.

## Stacked deployment contract

The `/api/v2/documenso/*` control routes accept up to 1 MiB per mutation, measured in bytes. Larger bodies return HTTP 413 with `PAYLOAD_TOO_LARGE` before JSON validation. Send binary uploads through the files API and reference the resulting resource in the control request. Split bulk metadata into smaller batches with distinct idempotency keys.

1. Use Node 24, npm 11.19.1 and PostgreSQL 15. Use a dedicated disposable database for integration tests. Start development services with `npm run dx:up`, copy `.env.example` only if `.env` is absent, run `npm ci`, then generate and migrate as below. Repeat deploy to verify idempotence. The tenant policy migration adds one bucket per active organisation. Application rollback can leave that table in place. Do not roll back usage or audit records with the application.
2. Supply a distinct server-only `DOCUMENSO_PROD_SIGNING_SECRET` from a secret manager (at least 32 random bytes). Rotation invalidates outstanding v1 bearer tokens. Keep `NEXTAUTH_SECRET` separate for session signatures. Send only one explicit credential. Session calls must come from the configured origin and include `x-tenant-id` when the user belongs to more than one organisation.
3. Mount each reviewed feature under `/api/v2` **after** the shared CSRF, rate and mutation middleware and **before** the tRPC catch-all. Use the same server-side feature gate for both aliases. The console and the live guard require both the feature list and a per-feature organisation list. Both default to empty. Enable only registered routes.
4. Send `Idempotency-Key` on create and `expectedVersion` in a patch. Send the current quoted version on deletion, e.g. `If-Match: "2"`. Missing or malformed preconditions return 428. Refresh on 409, then ask the user to reconcile edits. Reuse a key only for an unchanged request. A deleted key cannot replay private data. Ledger rows remain available for reconciliation.
5. The admission policy charges writes once for either alias. A 60-token burst refills at 30/s. Five server failures within 30 seconds open a per-tenant circuit. Honour Retry-After on 429 and 503. Monitor database errors separately. Standalone route tests must mount `protectProductionMutations(guard, postgresTenantPolicy(prisma))` before the handler and isolate their PostgreSQL tenant IDs. Use `CI=true npm run test:dev -w @documenso/app-tests -- production-studio.spec.ts` with a running application for the signed-session browser check.

If timestamping is required, configure `NEXT_PRIVATE_SIGNING_TIMESTAMP_AUTHORITY` as comma-separated HTTP(S) URLs. An empty setting opts out. Invalid entries fail signing before authority selection. Never put signing secrets in public environment variables.

## Exact Local & CI Verification Commands

Run every command from the repository root in a disposable development environment before marking a PR ready for review.

### 1. Formatting & Lint (Biome)

```bash
npx biome check .
```

### 2. Strict TypeScript Typecheck

```bash
npm run typecheck -w @documenso/remix
```

For targeted package or foundation checks:

```bash
npx tsc --noEmit --strict --verbatimModuleSyntax --target ES2022 --module ESNext --moduleResolution Bundler --esModuleInterop --resolveJsonModule --skipLibCheck --types node core/prod-foundation/*.ts core/prod-batch-*/*.ts core/prod-batch-*/__tests__/*.ts
```

### 3. Prisma Schema Validation

```bash
npm run with:env -- prisma validate --schema=packages/prisma/schema.prisma
```

When schema models or migrations change, also regenerate the client and verify migrations apply cleanly:

```bash
npm run prisma:generate
npm run prisma:migrate-deploy
```

### 4. Automated Test Suite with JSON Report (Vitest)

```bash
npm run with:env -- vitest run --config core/prod-foundation/vitest.config.ts --reporter=json --outputFile=vitest-report.json
npm test -w @documenso/lib
npm test -w @documenso/signing -- --run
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

## Collection validation and dependency checks

Run `npm ci` with lifecycle scripts enabled. The root postinstall must apply both patches or installation fails. The Docker build and runtime stages copy the patches before installing dependencies. Run `npx vitest run --config core/prod-foundation/vitest.config.ts validation-limits.test.ts` after changing validation dependencies.

The application still uses Zod 3.25.76. The local patch rejects oversized bounded arrays before element validation, rejects oversized v3 sets, and checks the error count between batches of up to 64 elements in asynchronous array validation. Synchronous validation checks between elements. A single element can emit multiple issues. Keep request size limits in place. The regression tests exercise CommonJS and ESM, including the embedded v4 array parser. Installations with scripts disabled lack this protection.

Run `npm audit --audit-level=high` and repeat with `--omit=dev`. The version scanner continues to flag Zod, Inngest and the Plain SDK for GHSA-mrhx-c7xc-m3w5. Track the migration of all consumers to a supported patched release. Remove the backport only after verifying both module formats and the service contracts. The CLI installer requires the updated tar extraction API in inngest-cli 1.58.1 or newer.

## Integrating a Studio feature

Work on the existing feature branch. Preserve both the feature commit and the reviewed foundation in its history. Keep the foundation branch available to older PRs. When a child is ready for the default branch, retarget it to main and rerun the full application, Docker, CodeQL and browser jobs.

1. Register the live factory after the shared production middleware and before the v2 catch-all. During a merge keep every existing import and mount, sorted by feature number. Wrap the live authentication guard in `tenantFeatureGuard` so the canonical endpoint and alias enforce the same policy.
2. Keep the global switch and the organisation list disabled by default. For example, in a disposable test deployment for F06, set `DOCUMENSO_PROD_FEATURES=R33-F06`, `DOCUMENSO_PROD_TENANTS_R33_F06=org_test` and an independent high-entropy `DOCUMENSO_PROD_SIGNING_SECRET`. Restart the server. Use an administrator session in the listed organisation. A team key cannot administer organisation-wide data. Never trust tenant or role claims supplied directly in a form.
3. Exercise the shipped Studio template against the live factory. POST with an Idempotency-Key of at least eight characters, then GET through the alias. Include expectedVersion in PATCH and a quoted If-Match version in DELETE. After a conflict reload the record. Retry a transient failure with the original key. Never retry a changed payload with that key.
4. Add a PostgreSQL contract file alongside the isolated tests. Call `verifyStudioFeature` with the live factory and a tenant-limited cleanup callback. Cover distinct domain risks separately. Check that a cross-tenant request cannot expose the resource, concurrent duplicate creates charge once, stale changes fail and deleted state is hidden.
5. Run the native migrations twice, the production Vitest configuration, strict batch type checks, Biome and Remix type checking. Use the following browser check from the repository root with a disposable migrated database on loopback. Substitute the ID implemented on your branch. Pass `--chromium=/path/to/chromium` only when using a system browser.

```sh
CI=true node_modules/.bin/dotenv -e .env -- node --import tsx scripts/ci/verify-studio-browser.ts --disposable R33-F06
```

To test all registrations replace the ID with `--mounted`. The verification workflow runs this after the native PostgreSQL tests. Keep the explicit `app.route('/api/v2', createLiveF06Route());` pattern so the test discovers new mounts. It fails if none match.

The browser check starts a temporary loopback server, mounts the selected Hono factories, bundles the shipped console and creates a database-backed organisation, administrator and signed session cookie. It verifies CSRF rejection, persisted create, reload, alias update, live progress, deletion and retained usage. After the journeys, it checks that demotion returns 403 and revocation returns 401. Dispose of the database afterwards. This leaves test accounts, tombstones and ledger entries. It does not exercise the Remix sign-in screen, reverse proxy or external providers.

### Record progress

Choose **Watch progress** on one row. The console subscribes to `GET /:id/events` with `Accept: text/event-stream`, the same tenant header as other reads and a numeric `Last-Event-ID`. Version zero requests full history. On reconnect send the last version processed, even if switching aliases. No credentials belong in the URL. The stream polls once a second, rechecks access and terminates after 20 seconds so the client can reconnect. Keep proxy buffering disabled and allow at least 20 seconds for streaming responses.

A transition carries only feature, record ID, version, status and checksum. A malformed cursor returns 400, an unavailable record returns 404 and a cursor ahead of the record or a damaged chain returns 409. Stop and reload after a conflict. Deletion ends the subscription. This feed reads the committed audit chain and does not deliver external webhooks. Load-test concurrent subscriptions against the target database pool before widening rollout.

To roll back, remove the organisation or feature from both configurations and restart the app. Keep the audit chain, usage and tombstones. No schema change or backfill is needed for this routing layer. Document additional secrets, data migrations, recovery steps, pending integration work and evidence on each PR. Keep #1, #2, #11 and #85 open.

## F04 service and API coverage

The verification job runs the PostgreSQL feature suite again under V8 after the normal evidence check. It requires at least 85% line coverage and 85% statement coverage across `core/prod-batch-1/f04_*.ts`, `apps/remix/server/api/prod-batch-1/f04-*.ts`. This includes unimported files matching those patterns. The report also shows branch and function coverage. Use the coverage step in .github/workflows/documenso-verification-gate.yml on a disposable migrated database with RUNNER_TEMP set to an absolute temporary directory. Keep the isolated coverage provider and Vitest versions in sync when upgrading. Run performance checks separately without instrumentation.

## F06 service and API coverage

The verification job runs the PostgreSQL feature suite again under V8 after the normal evidence check. It requires at least 85% line coverage and 85% statement coverage across `core/prod-batch-2/f06_*.ts`, `apps/remix/server/api/prod-batch-2/f06-*.ts`. This includes unimported files matching those patterns. The report also shows branch and function coverage. Use the coverage step in .github/workflows/documenso-verification-gate.yml on a disposable migrated database with RUNNER_TEMP set to an absolute temporary directory. Keep the isolated coverage provider and Vitest versions in sync when upgrading. Run performance checks separately without instrumentation.

### Measuring telemetry API traffic

The exporter keeps a separate queue of up to 1,000 spans per process. Routine requests are sampled at 10%, falling to 2% at 500 queued spans and 1% at 900. Errors and requests taking at least one second bypass sampling. When the queue is full a priority span displaces the oldest ordinary span. A full queue of priority spans drops additional spans and counts the loss against the correct tenant. The local request window continues to include unsampled requests.

Use **Refresh service metrics** in F11 or GET `/api/v2/documenso/telemetry-slo/service-health` under either alias as an enabled organisation administrator. This view counts requests handled by the telemetry API on one instance. The snapshot endpoint excludes its own reads. It reports P95, P99, client and server errors and requests lasting at least a second over the last 256 observations. The cache holds up to 128 organisations and resets on restart or eviction. Export counters are cumulative during that cache lifetime. The existing `/metrics` endpoint still reflects client-submitted diagnostic windows. Never charge, grant availability credits or page a responder based on those submissions.

To opt into exporting server spans, configure `DOCUMENSO_STUDIO_OTLP_ORIGIN` with a trusted collector's HTTPS origin or a loopback HTTP origin. A local collector can forward to the monitoring provider using its own credentials. No credentials, paths or query strings belong in the origin. Remove that variable or set `DOCUMENSO_DISABLE_TELEMETRY=true` and restart to stop export. The instance dashboard still works.

The worker batches at most 32 spans per request and selects all slow requests and HTTP errors before sampling ordinary successes. It adds a `studio.slo.breach` span event for a 5xx or one-second threshold breach. It emits generated span IDs, a keyed tenant label, method, status and timing. It omits request paths, IDs, queries, trace submissions, identities and credentials. A rejected batch or full queue increases the failure count without blocking API responses. These counters are diagnostic and can be lost on restart.

CI uses a disposable OpenTelemetry collector and checks that a private marker in the path, query and actor email never reaches its debug output. It also tests tenant separation, rejected requests, an unavailable collector and the opt-out. Before rollout, measure CPU overhead on the intended workload, connect the collector to the approved monitoring backend and confirm alert receipt and retention policy.

### Recovering priority telemetry

Apply migration `20261230000003_priority_spans` before starting the observer. The hot queue is limited to 1,000 spans. When every slot is occupied by priority traffic, a new priority event goes to the PostgreSQL retry table. Rejected, partially accepted and unavailable OTLP batches retain their errors, slow requests and anomaly events there too. Only the existing sanitized span projection and a pseudonymous tenant reference are written. The request does not wait for export or database recovery. The health view distinguishes failed primary attempts, retained spans and storage failures. Alert on nonzero `storageFailures`, oldest pending age and database growth.

Run `node --import tsx scripts/replay-priority-spans.ts` in a scheduled worker with the same database and trusted OTLP origin. The worker honors the telemetry disable switch. It claims 32 events per transaction, releases the lock before sending, retries failed batches with backoff, and deletes only the acknowledged lease. A crash can cause duplicate delivery. Deduplicate by trace and span IDs. Disabling the collector prevents new transmissions, including replay. Review stored data against your retention limits.

The PostgreSQL integration test fills the queue with 1,072 important events during an outage, checks isolation, simulates a rejected replay and recovers all 1,072 unique IDs through concurrent workers. Abrupt process loss before persistence or a simultaneous storage outage can still lose in-flight spans. Verify full exporter CPU cost separately.

## F11 service and API coverage

The verification job runs the PostgreSQL feature suite again under V8 after the normal evidence check. It requires at least 85% line coverage and 85% statement coverage across `core/prod-batch-3/f11_*.ts`, `apps/remix/server/api/prod-batch-3/f11-*.ts`. This includes unimported files matching those patterns. The report also shows branch and function coverage. Use the coverage step in .github/workflows/documenso-verification-gate.yml on a disposable migrated database with RUNNER_TEMP set to an absolute temporary directory. Keep the isolated coverage provider and Vitest versions in sync when upgrading. Run performance checks separately without instrumentation.

### Checking a Studio relationship

The stored F09 record is a policy preview. It cannot grant access or change SpiceDB. A server can request a fresh decision at `GET /api/v2/documenso/rebac-isolation/:id/check` or the roadmap alias. The response is scoped to the authenticated user, selected tenant and current policy version. Only an explicit positive response with a provider revision is eligible. A provider failure returns 503 and denies access.

Set `DOCUMENSO_SPICEDB_ORIGIN` to the deployment's HTTPS origin and configure `DOCUMENSO_SPICEDB_TOKEN` separately from the bearer signing key. Only loopback supports plain HTTP. Keep schema and relationship writes in the trusted provisioning service. The `spiceObject` helper maps both the resource and the user into tenant-specific object IDs. Use it for relationship provisioning as well. Each permission query requests full consistency. The check returns the provider's opaque revision in `checkedAt`.

A live check requires an active administrator membership and the user's numeric ID as the subject. Use the owning organisation ID, numeric team ID or primary envelope ID. Documents and templates require the current sender. Vaults, expanded tuples, service accounts and missing network or MFA evidence are denied. Client IP headers and submitted MFA flags do not grant access. Removing the provider configuration disables positive answers without deleting records.

The verification workflow starts an isolated in-memory SpiceDB instance on a random loopback port with a disposable key. It checks both aliases, a different tenant's relationship, actual grant and removal, missing resources, identity mismatch, invalid provider credentials, administrative demotion and untrusted network and MFA headers. Run this fixture only against disposable services. It installs a test schema.

### Enforcing R22 on document and template updates

Provision the `editor` relation for the namespaced user on `envelope` and `template` resources before enabling `R33-F09` and the organisation in `DOCUMENSO_PROD_TENANTS_R33_F09`. The shared update service resolves the resource and tenant from the locally authorized envelope. It requests a fully consistent editor decision immediately before the mutation. An explicit grant with a nonempty revision is required on every edit. A viewer relationship, conditional verdict or missing relationship does not authorize a write. Invalid credentials, timeouts, malformed responses, missing revisions and oversized decisions fail closed. No previous grant can be reused during an outage. Keep the signing and gateway keys separate.

Outside the rollout, the existing local authorization rules continue to apply. This adapter covers updates through `updateEnvelope`. Other mutation services still require their own enforcement checks. Run `node_modules/.bin/dotenv -e .env -- node_modules/.bin/vitest run --config packages/lib/vitest.config.ts scripts/ci/studio-rebac-writes.test.ts` against migrated disposable PostgreSQL. The test confirms that denied calls change neither the document title nor its audit log. The separate SpiceDB job checks grant and removal with the actual gateway.

## F09 service and API coverage

The verification job runs the PostgreSQL feature suite again under V8 after the normal evidence check. It requires at least 85% line coverage and 85% statement coverage across `core/prod-batch-2/f09_*.ts`, `apps/remix/server/api/prod-batch-2/f09-*.ts`, `auth/rebac/**/*.ts`. This includes unimported files matching those patterns. The report also shows branch and function coverage. Use the coverage step in .github/workflows/documenso-verification-gate.yml on a disposable migrated database with RUNNER_TEMP set to an absolute temporary directory. Keep the isolated coverage provider and Vitest versions in sync when upgrading. Run performance checks separately without instrumentation.

### Delivering Studio CloudEvents

The default Studio payload creates an isolated outbox record. Older records and requests without `queueDelivery: true` never enter network delivery. Delivery uses the existing transactional outbox and usage ledger. The worker runs separately. The operator must approve a specific destination for each tenant and workflow.

1. Enable F13 and the test tenant through the normal Studio switches on both processes. List exact HTTPS origins in `DOCUMENSO_WEBHOOK_ORIGINS`. Use standard port 443 and public IPv4 DNS. The worker rejects private or mixed IPv4 answers, connects directly to the checked address with the original TLS hostname, and never follows a redirect.
2. Set `DOCUMENSO_CLOUDEVENT_ROUTES` to a JSON array of objects with `id`, `tenantId`, `workflowId` and `targetWebhookUrl`. Each tenant, workflow and full URL combination must be unique. Use an immutable ID consisting of letters, digits, hyphens or underscores. A new destination requires a new approval.
3. Set the same private `DOCUMENSO_CLOUDEVENT_QUEUE_SECRET` in the web and worker environments. Give only the worker and receiver the corresponding `DOCUMENSO_CLOUDEVENT_KEY_<id>`. Generate separate random secrets of at least 32 characters for each purpose and subscription. Keep all keys out of the request, the logs and Git. Set `DOCUMENSO_CLOUDEVENT_DELIVERY=enabled` on both processes.
4. Start `node --import tsx scripts/workers/studio-cloudevents.ts` in the repository environment with database access. Add `--once` to process at most one eligible item per subscription. Enqueue an approved event explicitly. Monitor the transitions through either alias in Studio.
5. At the receiver, validate the raw UTF-8 body, Idempotency-Key, X-Documenso-Timestamp and X-Documenso-Signature. Remove the `v1=` prefix and use the `verifyMessage` helper in `core/prod-batch-3/f13_https.ts`. It checks an HMAC over `v1.<unix seconds>.<event ID>.<body>` and allows five minutes of clock skew. Store the event ID with the business write in one transaction. Repeated deliveries must return success without repeating the write.

A worker claims a 30-second lease before network I/O. Success requires a 2xx response. Transport errors, 408, 429 and 5xx use exponential delay with jitter until the attempt limit. Other failures enter DEAD_LETTERED. A versioned PATCH with status ENQUEUED and a nonempty operator note replays a dead letter without changing the event ID or charging again. An acknowledgement proves only that the receiver accepted the HTTP request. In-flight requests can finish after a shutdown. Stop the worker and remove the opt-in to pause new deliveries. Drain pending rows before rotating the queue key, since the original key authenticates their contents.

The PostgreSQL contract starts a disposable HTTPS receiver with an ephemeral certificate. It checks concurrent claims, two 503 responses, delayed retry, a dead letter, replay, acceptance, single billing, redirect refusal and rejection of changed event data. The local TLS test supplies the receiver address directly and tests public DNS filtering separately. No deployment subscriptions or external services are used.

## F13 service and API coverage

The verification job runs the PostgreSQL feature suite again under V8 after the normal evidence check. It requires at least 85% line coverage and 85% statement coverage across `core/prod-batch-3/f13_*.ts`, `apps/remix/server/api/prod-batch-3/f13-*.ts`. This includes unimported files matching those patterns. The report also shows branch and function coverage. Use the coverage step in .github/workflows/documenso-verification-gate.yml on a disposable migrated database with RUNNER_TEMP set to an absolute temporary directory. Keep the isolated coverage provider and Vitest versions in sync when upgrading. Run performance checks separately without instrumentation.

## Storage recovery and archive verification (R33-F17)

In a disposable development cluster use PostgreSQL 15 client programs on PATH and a loopback database on port 54320 with a test-only `documenso` role allowed to create databases. Run the following command after dependency installation.

```sh
node_modules/.bin/dotenv -e .env -- node --import tsx scripts/ci/studio-recovery.ts --disposable
```

The workflow uses the PostgreSQL service container's own tools. The drill creates two databases with random names, populates partitioned fixtures using the production placement helper and snapshots the first into memory. It tests authenticated encryption with a disposable key, rejects a damaged authentication tag, restores to the second database and compares every row including its partition. A later source update must be absent. It removes only databases that this invocation successfully created. Use CI timings for the fixture only. A production-sized restore, WAL replay and provider recovery exercise remain separate.

Use `DOCUMENSO_BACKUP_BUCKET`, `DOCUMENSO_BACKUP_OWNER` (12-digit account ID), `DOCUMENSO_BACKUP_REGION` and `DOCUMENSO_BACKUP_KMS_KEY_ARN` to bind an S3 archive verifier to one deployment. The deployment identity must be able to read object metadata, retention and the KMS-protected checksum. Keep credentials in the platform's credential provider. No storage credential or network endpoint belongs in a Studio request.

The external backup producer should write a versioned object at `<objectStorePrefix><tableName>/<recordId>/<lowercase-sha256>.dump` in the configured bucket. Use a full-object SHA-256 checksum, the configured KMS key and compliance retention covering at least the requested duration from upload. The archive transition issues a metadata request, checks the owner, object size, checksum, encryption, retention and version, then binds the receipt to the audit transition. It never uploads, deletes or rewrites a remote object. A missing checksum or rejected policy leaves the record unchanged. An unavailable verifier returns 503. Removal of the configuration blocks new archives and preserves prior receipts.

The Studio table distinguishes requested retention from verified object metadata. An archive receipt is evidence about the object at verification time. It cannot establish the contents of a database restore or ongoing point-in-time recovery coverage.

## F17 service and API coverage

The verification job runs the PostgreSQL feature suite again under V8 after the normal evidence check. It requires at least 85% line coverage and 85% statement coverage across `core/prod-batch-4/f17_*.ts`, `apps/remix/server/api/prod-batch-4/f17-*.ts`, `db/storage/**/*.ts`. This includes unimported files matching those patterns. The report also shows branch and function coverage. Use the coverage step in .github/workflows/documenso-verification-gate.yml on a disposable migrated database with RUNNER_TEMP set to an absolute temporary directory. Keep the isolated coverage provider and Vitest versions in sync when upgrading. Run performance checks separately without instrumentation.

## CI quality reports (R33-F15)

The verification workflow compiles the translation catalogs, loads the application’s v2 OpenAPI document and compares each operation with `scripts/ci/studio-openapi-baseline.json`. The fingerprint includes the HTTP operation, shared components, path parameters, security and OpenAPI version. Server URLs are excluded. A description change can trigger a review. Additions are reported and removals or changes fail. Reports reject repeated method and path pairs and accept up to 256 operations in each snapshot.

Run the following from the repository root with the native dependencies, generated Prisma client and a migrated, disposable PostgreSQL database on loopback.

```sh
npm run translate:compile
node_modules/.bin/dotenv -e .env -- node_modules/.bin/vitest run --config packages/lib/vitest.config.ts scripts/ci/studio-quality.test.ts
```

The test signs its measurements with an ephemeral Ed25519 key and verifies them through the live tenant-scoped API. It checks both aliases with 16 other tenants and times 80 in-process service reads at concurrency eight. The job summary shows the revision, drift counts, isolation results and measured P95. The 120 ms threshold applies only to this read fixture. The CI database is disposable. The ephemeral key has no authority in deployed environments.

For an intentional API change, inspect the change in the running app's `/api/v2/openapi.json` and its compatibility impact. Save the reviewed JSON from that endpoint to a private temporary file. To produce a proposed baseline from that file, run the following command and review the resulting diff before updating the committed baseline.

```sh
node --import tsx --input-type=module -e 'import {readFileSync} from "node:fs"; import {studioContracts} from "./scripts/ci/studio-contracts.ts"; console.log(JSON.stringify(studioContracts(JSON.parse(readFileSync(process.argv[1],"utf8"))),null,2))' /tmp/reviewed-openapi.json > /tmp/proposed-contracts.json
diff -u scripts/ci/studio-openapi-baseline.json /tmp/proposed-contracts.json
```

In a deployed Studio, configure `DOCUMENSO_CI_VERIFICATION_KEY` with a trusted producer's public Ed25519 key in SPKI PEM format. Keep the signing key outside pull request workflows. The producer signs the canonical JSON for `{tenantId, report}` after parsing defaults and before adding `evidenceSignature` in base64url. Submit through the organisation-scoped endpoint with a unique idempotency key. A verified signature identifies the original report. Status changes and waivers are distinct audit transitions. Removing the verification key prevents new passing verdicts. The CI fixture does not post to a deployed endpoint or sign with a deployment credential.
