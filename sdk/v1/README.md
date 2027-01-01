# SDK grant discovery and management v1.0.0

The frozen OpenAPI file describes discovery. The composed HTTP schema and the TLS protobuf service each provide seven operations. Both transports use the same enabled tenants, credentials, version, revocation state and PostgreSQL rate limiter. Package publication is still pending.

1. Generate the clients in a fresh directory with Docker, protoc, Go, Python 3 and the repository dependencies installed. Run from the repository root.

   ```bash
   export RUNNER_TEMP="$(mktemp -d)"
   bash scripts/ci/generate-studio-sdks.sh
   ```

2. Use the deployment origin as the client base URL. With both Studio feature gates enabled for your organisation, issue a grant in Studio. Copy its one-time key into your secret store. Do not include it in the URL, client bundle or request logs.
3. Call `GET /api/v2/documenso/sdk-api-grants/{id}/contract` with the grant ID, `Authorization: Bearer <key>` and `x-tenant-id` set to the issuing organisation ID. Compare the returned OpenAPI digest with SHA-256 of the exact bytes of `openapi.json`. The contract fingerprint additionally binds the version and scope.
4. Respect `Retry-After` on HTTP 429. Both route aliases share one budget. Rotation retires the old key immediately, suspension is reversible and revocation is final. Issue a new grant if the old grant is expired or tied to an obsolete digest.

Run `node sdk/v1/build-openapi.mjs /tmp/management.json` with a fresh output path to compose the frozen discovery operation with Studio list, issue, fetch, rotate/update, revoke/delete and SSE operations. Use Studio bearer auth for management and the grant secret only for discovery. Use a streaming HTTP client for incremental event consumption. CI verifies all seven operation names for each language, typechecks TypeScript, compiles Python, parses Go and emits the protobuf descriptor. Generated sources are temporary download artifacts. Test each client against a deployed service before publishing. Never reuse the frozen version for a breaking contract change.

## Run the TLS service

From the repository root with the normal server database and signing settings, enable R33-F16 only for the intended tenants. Start `node --import tsx scripts/serve-grant-grpc.ts /run/secrets/key.pem /run/secrets/chain.pem 50051`. The process listens on loopback only. Use a trusted certificate for the server name and place any external exposure behind a managed gRPC ingress. Restart after certificate rotation.

Call `documenso.sdk.v1.Contracts/GetGrantContract` with a grant ID, one `authorization` bearer token and one `x-tenant-id` metadata entry. Unavailable or revoked grants return `UNAUTHENTICATED`. A shared exhausted minute budget returns `RESOURCE_EXHAUSTED`. On exhaustion, read the numeric `retry-after` (seconds), `ratelimit-limit` and `ratelimit-remaining` gRPC trailers. Honor the 60-second backoff. Other service failures return `UNAVAILABLE`. The integration test creates a disposable TLS certificate, exercises both transports against PostgreSQL and removes the test key.

## Manage grants over gRPC

Send exactly one Studio bearer credential in `authorization` and one matching `x-tenant-id` metadata entry. SDK keys authorize discovery only. The server shares the live HTTP tenant policy and feature gate. The RPC request limit is 8 KiB.

| Method | Input and behavior |
| --- | --- |
| ListGrants | Optional positive limit. Results contain the current tenant's grants. |
| CreateGrant | Provide a unique 8–256 character visible ASCII idempotency key, grant name, SDK language and the single scope `contract:read`. Store the returned key immediately. Repeating the request never returns the secret again. |
| GetGrant | Supply the grant ID. The response includes the audit verdict. |
| UpdateGrant | Supply ID, expected version and status. A successful rotation returns one replacement key and retires the original. |
| DeleteGrant | Supply ID and expected version. A successful deletion preserves usage data. |
| WatchGrant | Supply ID and the last received version, or zero for all history. Resume after the last received version when the bounded stream ends. Cancellation closes the subscription. |

A stale version or conflicting replay returns `ABORTED`. Missing versions return `FAILED_PRECONDITION`. A foreign ID within a valid tenant returns `NOT_FOUND`. The TLS integration suite exercises issue, replay, reads, listing, rotation, denial, stream resumption, quota, deletion and ledger preservation on disposable PostgreSQL.

## Test generated clients without a deployed service

Use Node 24, JDK 17, Maven, Python 3 with pip and Go 1.23 or newer. Point both Prisma database URLs at a disposable loopback PostgreSQL database, apply the migrations, and run the following from the repository root. The test uses the generated sources in the same temporary directory as the generator. It installs Python dependencies there and removes the compiled test harness on exit.

```sh
export RUNNER_TEMP="$(mktemp -d)"
bash scripts/ci/generate-studio-sdks.sh
bash scripts/ci/test-grant-clients.sh
```

The test starts the real grant routes and mutation policy on a private loopback port. All four HTTP clients must read the current fingerprint and reject a different tenant. The TypeScript client also exercises all management operations, one-time credentials, stale updates, replay, stream resume, rotation and deletion. It checks P95 below 15 ms across 100 sequential generated discovery requests including database-backed admission. This measures the local gateway with the HTTP client and response decoding included. The TLS lifecycle test separately checks 100 sequential discovery calls over one real gRPC connection after rotation against the same 15 ms P95 target. Both checks include credential validation and PostgreSQL accounting on loopback.

Use a positive integer for the list limit. Both HTTP aliases and CreateGrant accept the same 8–256 visible ASCII characters for `Idempotency-Key` (bytes 0x21 through 0x7E). Internal spaces and non-ASCII keys are rejected before issuance. Send a quoted version in `If-Match` on PATCH and DELETE. On PATCH the header and `expectedVersion` must agree. A malformed header returns 400 and a mismatched version returns 409 without rotating the key. Existing Studio requests that send only the PATCH body version remain supported. Treat discovery status 503 as unavailable and never as proof of an active grant.

The management endpoints expose the grant identity, version, status, timestamps, audit checksum and public configuration. Only a successful initial issue or rotation includes an issued key. The stored credential digest, grant signature, audit history, idempotency key and request hash stay on the server. This also applies to replays, both HTTP aliases and event feeds.

The live HTTP aliases and TLS discovery share a PostgreSQL statement that checks the tenant, active version, expiry, exact scope, schema, fingerprint and credential digest before debiting the grant window. Rotation and deletion serialize against that check. Invalid credentials do not consume quota. The application verifies the returned projection again and keeps no authorization cache. No additional configuration is required.

For streaming clients, send Accept: text/event-stream and resume from the last delivered version. The TypeScript HTTP example and the TLS gRPC bridge use `readGrantTransition` to bind each event to the requested grant, the next cursor and the R33-F16 audit schema. A keep-alive comment has no cursor. Malformed, oversized, gapped or mismatched transitions fail closed. Never advance the saved cursor on a failed read.
