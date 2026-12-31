# Tenant telemetry and R07 alerts

On the Remix server, set `DOCUMENSO_STUDIO_OTLP_ORIGIN` to an HTTPS collector origin for OTLP JSON traces. Configure `DOCUMENSO_R07_ALERT_URL` and `DOCUMENSO_R07_ALERT_TOKEN` together for alerts. Use an HTTPS receiver and a separate random bearer credential of at least 32 characters. HTTP is restricted to 127.0.0.1 for the local contract. Omit both alert settings to disable alerts. Set `DOCUMENSO_DISABLE_TELEMETRY=1` to disable both outbound channels.

The receiver accepts a version 1 JSON POST with an opaque tenant HMAC, UUID, UTC timestamp, reason, HTTP status and rounded duration in ms. It must deduplicate on the Idempotency-Key header and return 2xx. Server errors, requests taking at least one second, and newly committed cost anomalies or SLO breaches generate alerts. Replayed submissions never repeat a window alert. No path, payload, trace notes or principal is exported.

Delivery runs independently of trace sampling. Each attempt is bounded to 1.2 seconds. Transport errors, HTTP 408, 429 and 5xx receive up to three jittered retries under a shared five-second deadline. A nonzero Retry-After stops immediate retries. Five failed alert deliveries for one tenant in 30 seconds open that tenant's circuit. After 15 seconds one request probes GET `/healthz` on the alert origin without credentials. Only a successful 2xx response permits a new delivery. Failures extend the cooldown by 15 seconds. The observer retains at most 1,024 circuits. This applies to alerts independently of the durable trace queue. Redirects are refused. The dashboard counts failed deliveries, overlapping sends for one tenant and reason, and drops above 32 concurrent sends. These are best-effort alerts. The burn rate is the observed server error ratio divided by a 0.1% budget over the latest 256 authenticated requests. Submitted windows use their own target.

Run the foundation Vitest suite against disposable PostgreSQL. The R07 contract starts a loopback receiver. The verification workflow also exercises a real OpenTelemetry collector with `scripts/ci/verify-studio-telemetry.ts`.

### Trace replay acknowledgement

Configure the OTLP/HTTP JSON receiver to return HTTP 200 with an application/json ExportTraceServiceResponse of at most 16 KiB. Empty success objects and partialSuccess warnings with zero rejected spans acknowledge the batch. Missing, malformed, oversized and partial rejection responses retain the priority batch for replay. Deduplicate retries by trace ID and span ID because the collector may have received some spans before the failure.

### CPU and delivery benchmark

Run `CI=true node_modules/.bin/dotenv -e .env -- node --import tsx scripts/ci/verify-telemetry-cpu.ts --disposable` with a migrated loopback PostgreSQL database. After warm-up, four groups of 1,024 authenticated list requests establish the process CPU baseline with external exports disabled. The observer replays each group of measured durations with one injected server error per group. CPU measurement includes trace delivery, the local receiver, an initial failed alert and its successful retry, and a final drain of pending work. The test checks delivery counts and requires observer CPU below 1.5% of baseline. This workload measures a batched trace burst. Sparse traffic and sustained collector outages require separate measurements.

Live trace exports carry at most 128 spans per request. A 25 ms timer flushes sparse batches and drain() completes them at shutdown. The 1,000-event buffer, tail retention and sampling probabilities stay unchanged. Rotating the signing key clears the live tenant windows.
