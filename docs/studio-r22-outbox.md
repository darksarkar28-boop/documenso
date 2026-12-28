# R22 policy notifications

Use the SpiceDB gateway for authorization. The outbox is for notifications only. Policy transactions append a minimal status, version, deletion flag and audit checksum. No relationship payload or credential is sent.

Run `node --import tsx scripts/replay-r22.ts` as a scheduled worker with the database environment, `DOCUMENSO_R22_OUTBOX_URL` (HTTPS receiver) and `DOCUMENSO_R22_OUTBOX_SECRET` (dedicated random key of at least 32 bytes). Reserve HTTP loopback for contract tests. Reject stale millisecond timestamps and verify the hex HMAC-SHA256 of the X-R33-Timestamp value, a dot and the raw request before processing. Deduplicate by CloudEvent source and ID. Return 2xx only after durable acknowledgement. Delivery is at least once and ordered per record. Replay runs through 50 due events, reclaims abandoned 30-second leases and retries with exponential backoff capped at one hour. Alert on persistent retry counts. Retain undelivered entries during cleanup.
