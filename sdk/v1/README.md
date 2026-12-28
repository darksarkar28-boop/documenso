# SDK grant discovery v1.0.0

The OpenAPI file describes one read operation. The protobuf service exposes the same operation over TLS. Both transports use the same enabled tenants, credentials, version, revocation state and PostgreSQL rate limiter. Package publication is still pending.

1. Generate the clients in a fresh directory with Docker, protoc, Go, Python 3 and the repository dependencies installed. Run from the repository root.

   ```bash
   export RUNNER_TEMP="$(mktemp -d)"
   bash scripts/ci/generate-studio-sdks.sh
   ```

2. Use the deployment origin as the client base URL. With both Studio feature gates enabled for your organisation, issue a grant in Studio. Copy its one-time key into your secret store. Do not include it in the URL, client bundle or request logs.
3. Call `GET /api/v2/documenso/sdk-api-grants/{id}/contract` with the grant ID, `Authorization: Bearer <key>` and `x-tenant-id` set to the issuing organisation ID. Compare the returned OpenAPI digest with SHA-256 of the exact bytes of `openapi.json`. The contract fingerprint additionally binds the version and scope.
4. Respect `Retry-After` on HTTP 429. Both route aliases share one budget. Rotation retires the old key immediately, suspension is reversible and revocation is final. Issue a new grant if the old grant is expired or tied to an obsolete digest.

Run `node sdk/v1/build-openapi.mjs /tmp/management.json` with a fresh output path to compose the frozen discovery operation with Studio list, issue, fetch, rotate/update, revoke/delete and SSE operations. Use Studio bearer auth for management and the grant secret only for discovery. Use a streaming HTTP client for incremental event consumption. CI verifies all seven operation names for each language, typechecks TypeScript, compiles Python, parses Go and emits the protobuf descriptor. Generated sources are temporary download artifacts. Test each client against a deployed service before publishing. Never reuse the frozen version for a breaking contract change.

## Run TLS discovery

From the repository root with the normal server database and signing settings, enable R33-F16 only for the intended tenants. Start `node --import tsx scripts/serve-grant-grpc.ts /run/secrets/key.pem /run/secrets/chain.pem 50051`. The process listens on loopback only. Use a trusted certificate for the server name and place any external exposure behind a managed gRPC ingress. Restart after certificate rotation.

Call `documenso.sdk.v1.Contracts/GetGrantContract` with a grant ID, one `authorization` bearer token and one `x-tenant-id` metadata entry. Unavailable or revoked grants return `UNAUTHENTICATED`. A shared exhausted minute budget returns `RESOURCE_EXHAUSTED`. Honor a 60-second backoff. Other service failures return `UNAVAILABLE`. The integration test creates a disposable TLS certificate, exercises both transports against PostgreSQL and removes the test key.
