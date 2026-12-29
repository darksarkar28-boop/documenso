# Hybrid field placement

Enable F03 only for tenants permitted to send OCR text and geometry to R38. Set server-only DOCUMENSO_R38_ENDPOINT to the HTTPS inference route and DOCUMENSO_R38_TOKEN to an independent random bearer secret (32 bytes or more). Omit both to keep the local engine. HTTP is accepted only on 127.0.0.1 for local testing.

Only HYBRID requests on the envelope-authorized live route send normalized tokens, version 1, tenantId, actorId, documentId and a requestId. Echo version and requestId with suggestions (unique zero-based index, fieldType and confidence between zero and one). The server computes geometry, Lamport counters and identifiers locally. Invalid responses, redirects, oversized replies, upstream errors and timeouts (300 ms for the entire request including body reads) use the deterministic rules. Review placements before applying them. No document bytes or user credentials are sent.

Run `node --import tsx scripts/serve-placements.ts 50053` behind a TLS reverse proxy. Route collaborators on a placement to the same instance. Connect at /v1/placements/{id} with Authorization Bearer and X-Tenant-Id. Only binary UTF-8 JSON frames are accepted. Send version 1, type delta and update matching the REST PATCH contract. The server rechecks access before returning each snapshot. After a conflict, fetch the latest REST snapshot and reconcile clocks before resubmission. On connection loss reconnect to receive the current version. Limit connections and rates at the proxy.

### Placement transport budget

The socket host authenticates every peer on each committed update. The feature guard must bind its signed ticket to the requested tenant and an enabled admin. Within a single update, sockets for the same tenant, placement, actor, email and role set share one authorized snapshot GET and one serialized binary response. Every distinct actor gets a separate envelope and membership check. The map is discarded after that update. New connections and stale writers always read a fresh authorized snapshot.

Run `node --import tsx scripts/ci/verify-placement-latency.ts` after installing dependencies. The transport test opens 50 distinct signed sessions for a single sender, sends 600 changes, and reconnects a client after each change. It checks 30,000 authorization decisions and all recipient versions. Delivery to the last peer must stay below 45 ms P95 and every reconnect below 250 ms. The endpoint uses an in-memory snapshot fixture to isolate the socket transport. The PostgreSQL contracts run separately.
