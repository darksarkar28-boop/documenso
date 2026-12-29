# Query calculated fields

Both F06 route aliases support GET /query with documentId, templateId, optional status, limit (1–50) and after. Treat next as opaque. A cursor is signed against the actor, tenant, document, template and status. Live ownership is checked again for every page. Responses project visible fields only and sort by reciprocal rank within each plan.

For GraphQL call GET /graphql with a URL-encoded query such as `{plans(documentId:"doc",templateId:"tpl",limit:5){items{id fields{key value score}} next}}`. Only one bounded read operation is accepted.

Start the loopback TLS service with `node --import tsx scripts/serve-formula-flight.ts key.pem chain.pem 50052`. Use the normal Studio environment including DOCUMENSO_PROD_SIGNING_SECRET and the F06 tenant allowlist. Pass a UTF-8 JSON object of the REST parameters in a Flight DoGet ticket. Supply one authorization bearer and one x-tenant-id metadata item. Clients receive Arrow IPC schema and record batches with id, status, version and JSON fields columns. The next cursor is in application metadata.

For additional R22 filtering set DOCUMENSO_F06_POLICY_URL to a trusted HTTPS endpoint and DOCUMENSO_F06_POLICY_TOKEN to a dedicated bearer secret. The server posts tenantId, actorId, ids (document then template) and read permission. Echo these identifiers with bitmap 0–3. Both bits are required in addition to local ownership. Return application/json within 300 ms and 16 KiB, including streamed data. Errors deny access. Omit both settings for local envelope authorization.

PostgreSQL plans against partial pair and status indexes. Apply migrations and ANALYZE after bulk ingestion. Work memory is 16 MiB per operator, parallel workers are disabled, sorts can spill and page size is capped. Measure the 10M-row SLA on the target hardware separately.
