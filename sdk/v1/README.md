# SDK grant discovery v1.0.0

The OpenAPI file describes one read operation. The protobuf file describes its proposed RPC equivalent. The HTTP route is implemented. A gRPC listener and package releases are still pending.

1. Generate the clients in a fresh directory with Docker, protoc, Go, Python 3 and the repository dependencies installed. Run from the repository root.

   ```bash
   export RUNNER_TEMP="$(mktemp -d)"
   bash scripts/ci/generate-studio-sdks.sh
   ```

2. Use the deployment origin as the client base URL. With both Studio feature gates enabled for your organisation, issue a grant in Studio. Copy its one-time key into your secret store. Do not include it in the URL, client bundle or request logs.
3. Call `GET /api/v2/documenso/sdk-api-grants/{id}/contract` with the grant ID, `Authorization: Bearer <key>` and `x-tenant-id` set to the issuing organisation ID. Compare the returned OpenAPI digest with SHA-256 of the exact bytes of `openapi.json`. The contract fingerprint additionally binds the version and scope.
4. Respect `Retry-After` on HTTP 429. Both route aliases share one budget. Rotation retires the old key immediately, suspension is reversible and revocation is final. Issue a new grant if the old grant is expired or tied to an obsolete digest.

CI verifies all four operation names, typechecks TypeScript, compiles Python, parses Go and emits the protobuf descriptor. Generated sources are temporary download artifacts. Test each client against a deployed service before publishing. Never reuse the frozen version for a breaking contract change.
