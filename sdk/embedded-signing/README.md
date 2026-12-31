# Embedded signing host

This TypeScript module integrates a host application with the existing Documenso signer at `/embed/sign/{recipientToken}`. It needs a separate HTTPS signing origin. Configure that origin on the host server. Never read it from a query string.

1. The host server verifies the user and the recipient assignment. Activate the F04 grant and verify the new grant token with an authenticated administrator request to `POST /api/v2/documenso/embedded-sdk/{id}/verify`, using the actual host origin. Keep the grant and administrator credentials on the server.
2. Check the returned status, scope, document, origin and expiration. Only return the verified session and the separately authorized recipient token for the same document and signer. Use a private, no-store response. A pending grant cannot open the frame.
3. Call `mountSigningFrame(container, { serviceOrigin, session, documentId, recipientToken, onEvent })`. Size the returned frame using the host layout. Call `dispose()` on logout, revocation or unmount. The frame closes on expiration, rejection and completion.
4. Notifications contain only action names. The handler checks the frame window and signing origin. Never use an event as proof of a signature. Fetch current status from Documenso before recording a completion.

Session checks in the browser protect against integration mistakes. The existing recipient link is a separate credential. Revoking a Studio grant alone does not invalidate a previously issued recipient link. Revoke that link through the signing application as well.

Pass the complete verification response, including `frameGrant`, to the SDK. The versioned reference is public metadata. The signing server validates the active grant, issued expiration, host origin, tenant, envelope and pending recipient before it restricts framing to the verified host. Existing recipient links issued without Studio keep their own access rules. Reissue older grants to populate the expiration and rotate the reference.

Run `node scripts/ci/pack-embedded-host.mjs` from the repository root to build the ESM host and declarations, package the allowlisted files, and test an offline install in a temporary directory. Use the displayed archive path to install it locally. This command does not publish a package.

### Optional structured field scoring

Set both server-only Remix variables `DOCUMENSO_R38_FIELDS_URL` (an HTTPS endpoint) and `DOCUMENSO_R38_FIELDS_TOKEN` (a dedicated random bearer secret of at least 32 characters). Leave both unset for local validation. Plain HTTP is accepted only on loopback for tests.

R38 receives a JSON POST with a random requestId, an opaque tenantKey and source. The source is one compact JSON declaration per line in key, type, required order. Use non-sensitive field identifiers. No signer data, document text, field contents, metadata or origin grants are supplied. Respond with application/json, echo requestId and tenantKey, and supply one ordered span per declaration in spans. Each span has a zero-based start, exclusive end and confidence from 0 through 1. Offsets cover each entire ASCII declaration, excluding line breaks.

The stored score uses 60% local validation and 40% mean verified confidence. A 300 ms deadline covering both response headers and body, an oversized or malformed response, missing coverage, invalid offsets or a correlation mismatch returns local scoring. Only field declarations can be assessed. The scorer cannot issue a token, loosen frame restrictions or grant access. Revocation never waits for the service.

Run `npm run with:env -- vitest run --config core/prod-foundation/vitest.config.ts f04_r38` against disposable PostgreSQL. The loopback fixture covers calibration, replay, denied access, fallback, revocation and schema compliance.

## Completion callbacks

Apply migration `20261230000002_embedded_completion`. When an envelope commits its first transition to COMPLETED, the deferred trigger reads the final signing state. Each active, unexpired, undeleted embedded session for a signed recipient in that organisation can enqueue one callback. Rollback discards the event. Browser messages cannot create a completion. The event contains the session, document and tenant identifiers, completion status and time. It contains no signer email, session token, PDF or signature.

Run `node --import tsx scripts/deliver-embedded-completions.ts` from a dedicated scheduled worker for each organisation. Configure the Studio feature and tenant gates for R33-F04, plus `DOCUMENSO_EMBED_CALLBACK_TENANT`, `DOCUMENSO_EMBED_CALLBACK_URL` (trusted HTTPS endpoint without credentials, query or fragment) and `DOCUMENSO_EMBED_CALLBACK_SECRET` (independent random secret of at least 32 bytes). Keep delivery credentials out of the browser and Remix server. Loopback HTTP is for CI fixtures only.

The worker attempts up to 50 due events and uses 30-second fenced leases. Failed deliveries retry on later runs with backoff capped at one hour. Alert on repeated failures. Delivery is at least once. Verify the raw request using `verifyCompletion` on the receiver or HMAC-SHA256 over the ASCII millisecond `x-r33-timestamp`, a dot and the exact UTF-8 body. Compare the hex `x-r33-signature` in constant time, allow at most five minutes of clock skew, check the expected tenant, source and event type, and require `Idempotency-Key` to equal the signed event ID. Commit a unique receipt for the source and ID together with the business effect. Acknowledge matching duplicates without repeating that effect. Retain receipts throughout the retry window. Never reuse a secret across tenants.

### Scorer recovery

The scorer shares a 300 ms budget across the request, body and up to three jittered retries on 429 and 5xx. A nonzero Retry-After ends the attempt. Five failed calls in 30 seconds open a per-tenant circuit and use local assessment immediately. After 15 seconds a single caller probes GET `/healthz` at the configured origin without credentials. A successful probe allows a fresh scoring request. A failed probe delays recovery for another 15 seconds. Each scorer retains up to 1,024 tenant circuits. The 35 ms offline benchmark includes schema parsing, local checks and assessment after the circuit opens. The separate 500 ms test includes the initial remote outage.
