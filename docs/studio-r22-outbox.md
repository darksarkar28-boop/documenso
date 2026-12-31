# R22 policy notifications

Use the SpiceDB gateway for authorization. The outbox is for notifications only. Policy transactions append a minimal status, version, deletion flag and audit checksum. No relationship payload or credential is sent.

Run `node --import tsx scripts/replay-r22.ts` as a scheduled worker with the database environment, `DOCUMENSO_R22_OUTBOX_URL` (HTTPS receiver) and `DOCUMENSO_R22_OUTBOX_SECRET` (dedicated random key of at least 32 bytes). Reserve HTTP loopback for contract tests. Reject stale millisecond timestamps and verify the hex HMAC-SHA256 of the X-R33-Timestamp value, a dot and the raw request before processing. Deduplicate by CloudEvent source and ID. Return 2xx only after durable acknowledgement. Delivery is at least once and ordered per record. Replay runs through 50 due events, reclaims abandoned 30-second leases and retries with exponential backoff capped at one hour. Alert on persistent retry counts. Retain undelivered entries during cleanup.

## Viewer consistency

GET on either policy check alias accepts an optional `X-Documenso-Zed-Token` header. Omit the header to force a fully consistent check. For viewer reads, callers can echo the opaque `checkedAt` token from a previous response. The worker can reuse a matching positive decision for up to 60 seconds, without extending the expiry on a hit. A different token requests at-least-as-fresh consistency at the gateway. The cache is bounded to 1,024 policy decisions and includes the provider credential identity, resource, tenant, principal, policy version and checksum.

Every request first validates the live local binding, active policy, conditions and proof. Denials and unavailable results are never cached. Writes, including editor checks, always require a fresh fully consistent decision. Use tokenless reads when immediate observation of an external revocation is required. The optional header requires no new server secret.

## Document and template writes

For organisations enabled by both `DOCUMENSO_PROD_FEATURES=R33-F09` and `DOCUMENSO_PROD_TENANTS_R33_F09`, configure the HTTPS SpiceDB gateway in `DOCUMENSO_SPICEDB_ORIGIN` and a separate server-only `DOCUMENSO_SPICEDB_TOKEN`. Only loopback tests may use HTTP. The policy schema must expose editor permission on both envelope and template resources.

Document and template updates, owner document cancellation or deletion and template deletion require local permission plus a fully consistent editor check. A conditional decision, denial, missing credential or provider outage prevents the write. The final database predicate verifies the same tenant and resource again. A recipient hiding a document from their own view keeps the separate local visibility rules. Organisations outside the rollout keep local authorization.

Permission checks allow 1.5 seconds per attempt and five seconds total. A 429 or 5xx permits at most three retries with jitter and the original consistency requirement. A nonzero Retry-After stops the check immediately. Unavailable providers never authorize a write. Before returning an allow, the service rechecks local membership and resource access plus the policy status, version and audit checksum.

### Permission gateway recovery

Expose an unauthenticated, non-redirecting GET `/healthz` on the configured SpiceDB gateway origin. Five failed transport calls (including exhausted 429 or 5xx responses) within 30 seconds open a per-process circuit for that tenant and gateway. Retries count once. A degraded gateway fails closed. After 15 seconds one request can probe without credentials. A successful 2xx probe permits a fresh permission check. Only that decision can authorize the write. A failed probe extends the cooldown by 15 seconds. The process retains at most 4,096 circuits.

### OWN-19 gateway transport

The default `DOCUMENSO_SPICEDB_TRANSPORT=http` preserves the SpiceDB HTTP gateway. Set `DOCUMENSO_SPICEDB_TRANSPORT=grpc-json` only for a gateway exposing unary `/contracts.auth.rebac.grpc.v1.PermissionsService/CheckPermission` over HTTP/2 with the `application/grpc+json` codec. This is an opt-in gateway contract. A native binary protobuf-only endpoint needs a compatible gateway. Supply the same origin and dedicated token described above, and serve the recovery endpoint on that origin.

The input carries consistency, resource, permission and subject. Both transports use identical tenant-scoped identifiers, bearer credentials and ZedToken rules. The response requires exactly one uncompressed permissionship and checkedAt JSON message, at most 16 KiB, and a successful gRPC status trailer. Resource exhaustion and unavailability use the existing retry budget. A transport change invalidates cached authorizations. A malformed reply or an unknown transport fails closed without falling through to a different protocol.

An HTTP/2-only gateway must serve GET `/healthz` over HTTP/2. Recovery uses the selected transport without sending credentials or following redirects. A terminal HEADERS frame reporting RESOURCE_EXHAUSTED or UNAVAILABLE uses the same bounded retry and circuit policy as a trailing status. Empty success responses never grant permission.

The OWN-19 JSON wire format permits only permissionship and checkedAt, which contains exactly one token. A contradictory flag or additional token metadata fails closed. Both transports reject malformed UTF-8 and require a dedicated bearer credential of 32–512 visible ASCII characters distinct from session and Studio signing secrets.
