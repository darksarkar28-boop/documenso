# Tenant telemetry and R07 alerts

On the Remix server, set `DOCUMENSO_STUDIO_OTLP_ORIGIN` to an HTTPS collector origin for OTLP JSON traces. Configure `DOCUMENSO_R07_ALERT_URL` and `DOCUMENSO_R07_ALERT_TOKEN` together for alerts. Use an HTTPS receiver and a separate random bearer credential of at least 32 characters. HTTP is restricted to 127.0.0.1 for the local contract. Omit both alert settings to disable alerts. Set `DOCUMENSO_DISABLE_TELEMETRY=1` to disable both outbound channels.

The receiver accepts a version 1 JSON POST with an opaque tenant HMAC, UUID, UTC timestamp, reason, HTTP status and rounded duration in ms. It must deduplicate on the Idempotency-Key header and return 2xx. Server errors, requests taking at least one second, and newly committed cost anomalies or SLO breaches generate alerts. Replayed submissions never repeat a window alert. No path, payload, trace notes or principal is exported.

Delivery runs independently of trace sampling. Each attempt is bounded to 1.2 seconds. Transport errors, HTTP 408 and 5xx receive one retry. Redirects are refused. The dashboard counts failed deliveries, overlapping sends for one tenant and reason, and drops above 32 concurrent sends. These are best-effort alerts. The burn rate is the observed server error ratio divided by a 0.1% budget over the latest 256 authenticated requests. Submitted windows use their own target.

Run the foundation Vitest suite against disposable PostgreSQL. The R07 contract starts a loopback receiver. The verification workflow also exercises a real OpenTelemetry collector with `scripts/ci/verify-studio-telemetry.ts`.

### Trace replay acknowledgement

Configure the OTLP/HTTP JSON receiver to return HTTP 200 with an application/json ExportTraceServiceResponse of at most 16 KiB. Empty success objects and partialSuccess warnings with zero rejected spans acknowledge the batch. Missing, malformed, oversized and partial rejection responses retain the priority batch for replay. Deduplicate retries by trace ID and span ID because the collector may have received some spans before the failure.
