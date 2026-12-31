# Cache invalidation

Set DOCUMENSO_BENCHMARK_REDIS_URL to a TLS Redis URL and DOCUMENSO_BENCHMARK_CACHE_KEY to a dedicated random secret of at least 32 bytes. To purge tagged derivatives on update or deletion configure DOCUMENSO_EDGE_PURGE_URL and a separate DOCUMENSO_EDGE_PURGE_TOKEN. The receiver must accept a bearer-authenticated POST with a tags array of opaque cache keys. Disable external purging by omitting both. Live private responses always use no-store. PostgreSQL version checks and deletion filtering remain authoritative even when invalidation fails.

Set DOCUMENSO_BENCHMARK_PRIMARY_URL to the same writable PostgreSQL primary and schema as Prisma, using a direct PostgreSQL URL without Prisma query parameters. Use an account with SELECT access to the benchmark table. Each instance opens at most two prepared connections, with certificate verification outside loopback. The pool reads live tenant, deletion and version metadata on every request. If disabled or unavailable the normal Prisma connection performs the same check.

Run the studio-cache Vitest fixture against local PostgreSQL and Redis on port 16379. It alternates equally sized baseline and versioned-cache batches through two Hono servers for fresh records and 64-transition histories separately. Timings include auth and body transfer. Deployments must measure their own traffic.

The cache batches Redis misses per tenant with MGET. Each primary fast path checks the live tenant, deletion state, row version and PostgreSQL tuple revision (xmin). A mismatch reloads the full header. The tuple revision also binds the cached payload, including after SQL changes that leave the logical version intact. Reuse an immutable response view with copy-on-read JSON and dates. Private metadata expires within 60 seconds and is limited to 128 entries. Query failures revert to the normal Prisma check.

The HTTP test uses persistent Node HTTP connections to both servers. Warm up both replicas with four separate IDs to establish the connections and prepared statements. The measured series includes cold reads for every newly created ID. Each fixture sends 4,096 requests per arm in alternating groups of eight. Time runs from request creation through the complete response body. After each group, verify every status, cache policy, audit result, ID, version and tenant. Both independently measured P95 reductions must reach 40%. The HTTP metric excludes JSON assertion work on the load generator.

## Admin document details

After a live database authorization and revision check, the loader returns a fresh deserialized copy of a warm private view in the initial data. A miss or changed revision streams the projection and revalidates it before delivery. Neither path shares a mutable document between callers.

Enable `R33-F21` in `DOCUMENSO_PROD_FEATURES` and add the organisation ID to `DOCUMENSO_PROD_TENANTS_R33_F21`. The admin middleware passes the authenticated actor ID through the React Router request context. Every read rechecks that actor against the primary database. The server resolves team and organisation from the document. Other organisations use the uncached projection. Revoked or disabled admins cannot read a previously cached result.

The loader fetches only displayed fields and excludes recipient tokens and envelope authentication settings. Each active worker retains up to 32 serialized views of at most 256 KiB each for three seconds. The key includes actor, organisation, team, envelope and PostgreSQL tuple revisions for the envelope, recipients, fields and signatures. Concurrent misses for one revision share a load. An edit, signature deletion or soft deletion changes the revision. Hard deletion prevents any lookup. No document contents enter shared Redis or the CDN. The existing encrypted Redis cache remains scoped to performance records.

On migrated disposable loopback PostgreSQL, run `node_modules/.bin/dotenv -e .env -- node_modules/.bin/vitest run --config packages/lib/vitest.config.ts scripts/ci/studio-document-cache.test.ts`. The test compares the previous full loader with the new private view using the same document, eight recipients and 512 reads per mode at concurrency eight. It checks identical displayed content and requires at least 40% lower P95. This measures server data access after session resolution. HTTP rendering and deployment latency are separate.

The authenticated parent checks the signed session once per request. Its admin child rejects embedded, disabled or non-admin actors and sets private, no-store on responses. No session decision survives the request. Up to 32 revision lookups waiting in the same event loop turn for the same actor can share one SQL statement. A request arriving after dispatch gets a new check. Missing rows and database errors never fall back to a stale view.

To measure signed HTTP reads, use the same local database and command with `scripts/ci/studio-admin-http.test.ts` and a disposable `NEXTAUTH_SECRET`, for example `export NEXTAUTH_SECRET="$(openssl rand -hex 32)"`. The fixture compares the three original session resolutions and original loader with the authenticated middleware and new data path. Each arm includes 2,048 reads across four documents at concurrency eight, alternating order between rounds. Changes every eight rounds exercise invalidation. The test also checks embed rejection, admin demotion and session revocation. The 40% P95 target includes HTTP, authentication and response decoding. It excludes HTML rendering, client hydration and external network time.

On the admin document route the server checks the actor and document revision before it returns any deferred result. Enabled organisations use React Router streaming with a loading state while the projection resolves. Disabled organisations receive a fully resolved view. The authorization and no-store rules apply in both modes. A role change, disabled admin or missing document fails before the loader can return a stream.

The 40% reduction gate compares the observed P95 with 60% of the baseline before rounding. A reduction of 39.999% remains a miss.

On a miss or an uncached read the server repeats the authorization and revision query after reading the document. Both checks reject fields from a different envelope and signatures attributed to a different recipient. A changed revision, moved team, missing document or revoked administrator invalidates the entire result before serialization. If this happens after streaming starts, the page displays a generic error and a link back to the document list. The loader never substitutes an earlier cached result. Navigating to another document resets the loading boundary.

The mounted Chromium verification renders the same admin stream boundary on the server, hydrates it in Chromium, navigates to a pending document, rejects the read and opens a third document successfully. The fixture controls completion and checks that neither the previous title nor the rejection detail is displayed. This boundary check is separate from full-page and signed HTTP latency measurements.

## Production browser verification

Build the Remix workspace first. Use a migrated, disposable PostgreSQL database with both database URLs on 127.0.0.1. From the repository root run the following command with Playwright Chromium installed. Set LOCAL_CHROME to use an existing Chromium executable.

```sh
CI=true NODE_ENV=production HOST=127.0.0.1 PORT=38251 NEXT_PUBLIC_WEBAPP_URL=http://127.0.0.1:38251 NEXTAUTH_SECRET="$(openssl rand -hex 32)" node_modules/.bin/dotenv -e .env -- node --import tsx scripts/ci/verify-admin-navigation.ts --disposable
```

The script starts the compiled server from the Remix workspace and signs a fresh admin session. Chromium must receive JavaScript and CSS assets without errors and open the audit log panel interactively. It loads two real document pages, edits the first title in PostgreSQL, returns to the first page, then revokes the session. It requires private responses, updated content, isolation between documents and a sign-in redirect after revocation. This test covers browser behavior. The separate signed HTTP fixture measures latency.

Append `--timing` to measure signed full navigations. The isolated server switches the feature flag between requests. Four warm-up pairs are followed by 32 interleaved pairs on the same session and two documents. Each request must show the expected title and omit the other document's title. The report separates request-to-first-byte and navigation-to-visible-title P95. Keep the signed HTTP data benchmark and its 40% gate separate from these browser diagnostics.

The API shard runs this browser check once against the downloaded production build on its migrated loopback database before seeding. The job summary records signed first-byte and visible-title P95 for both modes. Asset, interaction, tenant isolation, title refresh and session checks must pass. A browser timing regression still requires investigation even when the separate 40% loader and HTTP data gates pass.
