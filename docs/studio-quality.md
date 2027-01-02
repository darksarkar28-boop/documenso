# Studio quality reports

The verification job compares the live v2 operations with a committed OpenAPI fingerprint. It runs 96 fixed foreign tenant probes and eight generated sequences of four operations. The revision SHA and sequence index reproduce the operation order, tenant slot, alias, version, cursor and list limit. The 128 signed denials include event replay. Every generated request is also repeated with a spoofed tenant header and followed by a foreign list read. The full owner row must stay unchanged after each sequence. Another 80 authenticated owner reads run at concurrency eight. The job summary reports drift, denials and p95. Policy checks and Studio verification run on independent runners. The final gate requires both jobs to succeed and measures elapsed time from the earlier start through the final check, including any intervening runner queue. It rejects missing timestamps, future timestamps and elapsed times of 480 seconds or more. Global CodeQL, builds and full E2E run separately.

The server receives an Ed25519 SPKI PEM public key in DOCUMENSO_CI_VERIFICATION_KEY. In a trusted reporting job configure the same public key, DOCUMENSO_CI_REPORT_ORIGIN (HTTPS with no path), DOCUMENSO_CI_REPORT_TENANT and DOCUMENSO_CI_REPORT_TOKEN (a dedicated short-lived tenant admin bearer credential). Keep production credentials and signing keys out of pull request jobs.

Normalize the report with f15CreateSchema. Sign the UTF-8 canonicalJson of { tenantId, report } without evidenceSignature, then put the base64url Ed25519 signature in evidenceSignature. Use `node --import tsx scripts/report-quality.ts < signed-result.json` in the trusted job. The worker requires a complete 40-character Git SHA and verifies the signature before sending. An identical report uses the same idempotency key on retry. A mismatched tenant, receipt, commit or request hash fails reporting. Only a verified PASSED verdict exits successfully.

On migrated loopback PostgreSQL run `npm run translate:compile` followed by `npm run with:env -- vitest run --config packages/lib/vitest.config.ts scripts/ci/studio-quality.test.ts`. The test generates a fresh key pair and runs a real HTTP client and receiver without deployment credentials.

## Studio coverage

The workflow retains the ordinary JSON evidence run. It then installs the pinned coverage provider once and runs the foundation suite once under V8. A second instrumented suite exercises the signed quality report and OpenAPI comparison. The PDF and API checks use the same compiled translations.

The coverage check merges the two reports by source location. F04, F06, F09, F11, F13, F15 and F17 must each cover at least 85% of lines and 85% of statements across their own service and API modules. F09 includes the ReBAC adapters. F17 includes the database storage adapter. A missing source group, absent report or zero denominator fails the gate. The wall clock still counts runner queues and both jobs must pass.

To reproduce the coverage run, use the disposable database and compiled translations described above. Run the coverage step from `.github/workflows/documenso-verification-gate.yml` with `RUNNER_TEMP` pointing to a writable temporary directory. The two Istanbul JSON reports are in the `foundation` and `quality` subdirectories of the generated coverage directory.
