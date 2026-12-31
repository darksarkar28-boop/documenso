# Query calculated fields

Both F06 route aliases support GET /query with documentId, templateId, optional status, limit (1–50) and after. Treat next as opaque. A cursor is signed against the actor, tenant, document, template and status. Live ownership is checked again for every page. Responses project visible fields only and sort by reciprocal rank within each plan.

For GraphQL call GET /graphql with a URL-encoded query such as `{plans(documentId:"doc",templateId:"tpl",limit:5){items{id fields{key value score}} next}}`. Only one bounded read operation is accepted.

Start the loopback TLS service with `node --import tsx scripts/serve-formula-flight.ts key.pem chain.pem 50052`. Use the normal Studio environment including DOCUMENSO_PROD_SIGNING_SECRET and the F06 tenant allowlist. Pass a UTF-8 JSON object of the REST parameters in a Flight DoGet ticket. Supply one authorization bearer and one x-tenant-id metadata item. Clients receive Arrow IPC schema and record batches with id, status, version and JSON fields columns. The next cursor is in application metadata.

For additional R22 filtering set DOCUMENSO_F06_POLICY_URL to a trusted HTTPS endpoint and DOCUMENSO_F06_POLICY_TOKEN to a dedicated bearer secret. The server posts tenantId, actorId, ids (document then template) and read permission. Echo these identifiers with bitmap 0–3. Both bits are required in addition to local ownership. Return application/json within 300 ms and 16 KiB, including streamed data. Errors deny access. Omit both settings for local envelope authorization.

PostgreSQL plans against partial pair and status indexes. Apply migrations and ANALYZE after bulk ingestion. Work memory is 8 MiB per operator. Parallel workers and JIT are disabled for the scan. At most 51 records including the cursor lookahead are returned to the service. Each projected field and rank array must be at most 64 KiB and 64 entries. The service rejects an invalid page as unavailable before ranking or Arrow encoding.

## Scale and spill verification

On migrated disposable PostgreSQL with at least 4 GiB free, run `MALLOC_ARENA_MAX=4 node_modules/.bin/dotenv -e .env -- node --max-old-space-size=192 --max-semi-space-size=12 --import tsx scripts/ci/verify-formula-scale.ts --disposable`. A single connection creates temporary data and both partial indexes. Of ten million searchable records, ten thousand belong to the test tenant and contain 64 evaluated fields each. Other rows carry the indexed selectors. The fixture calls the production service including live owner checks, a local two-bit policy decision, status filtering, cursor validation and ranking for 64 pages of 50. It checks P95 below 120 ms, process peak RSS below 512 MiB, rejection of an oversized projection, and a separate external sort that must spill to disk. Disconnecting removes the temporary table.

The disposable Linux test adds the Node process high-water RSS to the peak RSS of its pinned PostgreSQL backend, including four concurrent callers sharing that connection. The sum must be below 512,000,000 bytes even if the peaks occur at different times. The backend reads only its own VmHWM counter from /proc/self/status with pg_read_file. Use the disposable PostgreSQL test administrator for this command. Never grant file access to the application role. The production query requires no additional privileges.

The single-operation GraphQL endpoint permits each field once per selection set, caps aliases at 64 characters and rejects fragments to prevent response amplification. The database projection also bounds record IDs and statuses. An invalid record fails the entire page.

The same disposable scale command also starts loopback HTTP and Flight servers on random ports. Each transport reads 32 authenticated pages, rotates request order and verifies the same rows, ranked visible fields and cursor. Each P95 must be below 120 ms, including response decoding. The Node high-water check now spans all transports and must stay under 512,000,000 bytes. The combined measurement is a bound for the exercised workload. Deployments must separately constrain worker memory and account for additional database connections.

For a dedicated Linux query worker use `MALLOC_ARENA_MAX=4` on glibc and launch Node with `--max-old-space-size=192 --max-semi-space-size=12`. These constrain allocator arenas and V8 generations. Native transport buffers and the PostgreSQL process still count toward the measured total. Each projected JSON array is byte-bounded in SQL and decoded per row, including validation of the lookahead row. Index creation uses 12 MiB of maintenance work memory and the disposable session uses 4 MiB of temporary buffers. The high-water counters span fixture creation through the final failure probe.

The policy adapter retries 429 and 5xx responses up to three times with jitter inside the original 300 ms deadline. A nonzero Retry-After ends the attempt without waiting. Both bitmap bits must be granted. The service rechecks local access after a remote allow so a sender disabled during the policy request cannot read fields. Provider failure returns 503 without a cached or unfiltered page.

### Request scope

Send each REST query parameter once. The GraphQL GET endpoint accepts a single query parameter named `query`. Repeated keys are rejected after decoding, including percent-encoded aliases. Flight requires one bearer credential and one tenant header. Repeated metadata, invalid UTF-8 and ambiguous scopes are rejected. Both document and template access are required before querying calculated fields.
