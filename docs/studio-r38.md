# Hybrid field placement

Enable F03 only for tenants permitted to send OCR text and geometry to R38. Set server-only DOCUMENSO_R38_ENDPOINT to the HTTPS inference route and DOCUMENSO_R38_TOKEN to an independent random bearer secret (32 bytes or more). Omit both to keep the local engine. HTTP is accepted only on 127.0.0.1 for local testing.

Only HYBRID requests on the envelope-authorized live route send normalized tokens, version 1, tenantId, actorId, documentId and a requestId. Echo version and requestId with suggestions (unique zero-based index, fieldType and confidence between zero and one). The server computes geometry, Lamport counters and identifiers locally. Invalid responses, redirects, oversized replies, upstream errors and timeouts (300 ms for the entire request including body reads) use the deterministic rules. Review placements before applying them. No document bytes or user credentials are sent.

Run `node --import tsx scripts/serve-placements.ts 50053` behind a TLS reverse proxy. All instances must use the same primary PostgreSQL database. A worker with active connections checks committed versions every 16 ms while idle and every 5 ms during active edits, grouping up to 256 distinct tenant and placement pairs per query. Polls never overlap. Only changed records trigger authorized snapshot reads. An additional access check every 30 seconds removes idle revoked sessions. Database failure closes affected sockets so the client can reconnect. Connect at /v1/placements/{id} with Authorization Bearer and X-Tenant-Id. Only binary UTF-8 JSON frames are accepted. Send version 1, type delta and update matching the REST PATCH contract. The server rechecks access before returning each snapshot. After a conflict, fetch the latest REST snapshot and reconcile clocks before resubmission. On connection loss reconnect to receive the current version. Limit connections and rates at the proxy.

### Placement transport budget

The socket host authenticates every peer on each committed update. The feature guard must bind its signed ticket to the requested tenant and an enabled admin. Within a single update, sockets for the same tenant, placement, actor, email and role set share one authorized snapshot GET and one serialized binary response. Every distinct actor gets a separate envelope and membership check. The map is discarded after that update. New connections and stale writers always read a fresh authorized snapshot.

Run `node --import tsx scripts/ci/verify-placement-latency.ts` after installing dependencies. The transport test opens 50 distinct signed sessions for a single sender, sends 600 changes, and reconnects a client after each change. It checks 30,000 authorization decisions and all recipient versions. Delivery to the last peer must stay below 45 ms P95 and every reconnect below 250 ms. The endpoint uses an in-memory snapshot fixture to isolate the socket transport. The PostgreSQL contracts run separately.

The PostgreSQL worker test connects to two separate socket servers and writes through a third REST app. It verifies updates in both directions, reconnect catch-up and disabled-sender denial. Thirty REST updates must reach all 50 sockets in under 45 ms P95 with a reconnect under 250 ms. Every message carries the latest committed snapshot. Intermediate versions may be coalesced between ticks.

## Reconciling edits across workers

Send the observed record version with each delta. If two sessions edit the same version, one write commits and the other receives 409. Fetch the current snapshot before retrying. Preserve the original edit clock on replay. Assign a newer Lamport clock only to a new user action.

Compacted snapshots retain the field ID, actor and Lamport clock of each deletion. They discard the deleted geometry. A stale edit cannot restore the field. An equal-clock deletion wins over the same actor's update. Two different updates from the same actor at one clock use canonical field ordering. Old snapshots with only deleted IDs use their recorded maximum clock as the boundary. No database migration is required. Keep all writers on this version while relying on deletion history.

Run the PostgreSQL and socket checks against a loopback database with `npm run with:env -- vitest run --config core/prod-foundation/vitest.config.ts f03_workers f03_compaction`.
