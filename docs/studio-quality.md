# Studio quality reports

The verification job compares the live v2 operations with a committed OpenAPI fingerprint. It measures 96 foreign tenant operations and 80 authenticated owner reads at concurrency eight. The job summary reports drift, denials and p95. The Studio workflow measures elapsed seconds from the first policy step through the final mounted browser test and requires less than 480 seconds. Global CodeQL, builds and full E2E run separately.

The server receives an Ed25519 SPKI PEM public key in DOCUMENSO_CI_VERIFICATION_KEY. In a trusted reporting job configure the same public key, DOCUMENSO_CI_REPORT_ORIGIN (HTTPS with no path), DOCUMENSO_CI_REPORT_TENANT and DOCUMENSO_CI_REPORT_TOKEN (a dedicated short-lived tenant admin bearer credential). Keep production credentials and signing keys out of pull request jobs.

Normalize the report with f15CreateSchema. Sign the UTF-8 canonicalJson of { tenantId, report } without evidenceSignature, then put the base64url Ed25519 signature in evidenceSignature. Use `node --import tsx scripts/report-quality.ts < signed-result.json` in the trusted job. The worker requires a complete 40-character Git SHA and verifies the signature before sending. An identical report uses the same idempotency key on retry. A mismatched tenant, receipt, commit or request hash fails reporting. Only a verified PASSED verdict exits successfully.

On migrated loopback PostgreSQL run `npm run translate:compile` followed by `npm run with:env -- vitest run --config packages/lib/vitest.config.ts scripts/ci/studio-quality.test.ts`. The test generates a fresh key pair and runs a real HTTP client and receiver without deployment credentials.
