# Cache invalidation

Set DOCUMENSO_BENCHMARK_REDIS_URL to a TLS Redis URL and DOCUMENSO_BENCHMARK_CACHE_KEY to a dedicated random secret of at least 32 bytes. To purge tagged derivatives on update or deletion configure DOCUMENSO_EDGE_PURGE_URL and a separate DOCUMENSO_EDGE_PURGE_TOKEN. The receiver must accept a bearer-authenticated POST with a tags array of opaque cache keys. Disable external purging by omitting both. Live private responses always use no-store. PostgreSQL version checks and deletion filtering remain authoritative even when invalidation fails.

Set DOCUMENSO_BENCHMARK_PRIMARY_URL to the same writable PostgreSQL primary and schema as Prisma, using a direct PostgreSQL URL without Prisma query parameters. Use an account with SELECT access to the benchmark table. Each instance opens at most two prepared connections, with certificate verification outside loopback. The pool reads live tenant, deletion and version metadata on every request. If disabled or unavailable the normal Prisma connection performs the same check.

Run the studio-cache Vitest fixture against local PostgreSQL and Redis on port 16379. It alternates equally sized baseline and versioned-cache batches through two Hono servers for fresh records and 64-transition histories separately. Timings include auth and body transfer. Deployments must measure their own traffic.
