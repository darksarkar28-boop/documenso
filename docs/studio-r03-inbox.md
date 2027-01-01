# R03 workflow delivery

Configure the server and dedicated worker with `DOCUMENSO_PROD_FEATURES=R33-F13`, `DOCUMENSO_PROD_TENANTS_R33_F13`, `DOCUMENSO_CLOUDEVENT_DELIVERY=enabled`, an HTTPS origin allowlist in `DOCUMENSO_WEBHOOK_ORIGINS`, and `DOCUMENSO_CLOUDEVENT_ROUTES` as a JSON array of objects with id, tenantId, workflowId and targetWebhookUrl. Choose an alphanumeric subscription ID suitable for an environment variable suffix. Configure a separate random `DOCUMENSO_CLOUDEVENT_QUEUE_SECRET` on both services. The worker and the matching receiver share `DOCUMENSO_CLOUDEVENT_KEY_<id>` per subscription. Use independent secrets with at least 32 random bytes. Keep delivery keys out of the Remix app.

Set queueDelivery to true on create. Run `node --import tsx scripts/workers/studio-cloudevents.ts --once` for a single sweep or omit the flag for a continuous worker. The stored, sealed event survives retries and operator replay. Never generate a new message ID on retry.

Map each receiving path to one trusted ReceiverRoute. Pass the original POST Request, route and a WorkflowInbox to receiveR03. Forward its status without redirects. Cap requests at 1 MiB and configure a read deadline. In one database transaction, insert a unique (source, id), store the authenticated raw body and enqueue the workflow. On collision compare the original bytes and reject a mismatch. Only return accepted or duplicate after commit. Retain receipts through the full replay horizon. The receiver permits five minutes of clock skew and an optional prior key with a fixed expiry in epoch milliseconds.

Run the foundation Vitest suite on disposable PostgreSQL for loopback TLS delivery, receipt, retries, replay, isolation, rotation and a failed inbox.

## Enqueue durability and latency

The live sender inserts the outbox record and its usage charge in a single PostgreSQL statement. Only an accepted event creates a ledger entry. A retry reads the committed winner in a fresh snapshot and rejects a changed request. A ledger failure rolls back the outbox write.

With an isolated, migrated loopback PostgreSQL database in `.env`, run `CI=true node_modules/.bin/dotenv -e .env -- node --import tsx scripts/ci/verify-cloudevent-enqueue.ts --disposable`. The CI fixture submits 160 unique events for four tenants through the authenticated Hono route, checks replays and counts, and removes its own rows. The 50 ms P95 budget covers durable enqueue. The report separately times the whole request, including tenant policy. The delivery worker stays off during the test. Run the foundation Vitest suite for concurrent deduplication, rollback and the signed R03 loopback delivery tests.

## Handling damaged audit history

Apply migration `20261230000001_f13_quarantine` before starting the new worker. A worker that detects invalid audit history records a `quarantined_at` timestamp and emits `CORRUPT` for the subscription. Future polls skip that row across restarts. The worker preserves the original evidence, status, attempt count, version and ledger. Another due event can proceed on the next poll.

Alert on `CORRUPT` and inspect quarantined rows scoped to the affected tenant and subscription. Preserve a copy for investigation. Allow redelivery only after restoring trusted evidence, checking the chain and envelope seal, and reconciling the original event ID with the receiver. Clear the timestamp only on that repaired row in the same transaction. Never create a replacement usage charge.
