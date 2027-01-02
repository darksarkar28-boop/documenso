# HSM and RFC 3161 evidence

This opt-in Studio API is for envelope owners who are also organisation administrators.
Enable `R33-F02` in `DOCUMENSO_PROD_FEATURES` and list the organisation ID in
`DOCUMENSO_PROD_TENANTS_R33_F02`. To disable access, remove the tenant and restart the service.
Retain audit and usage rows. Use an administrator session with a same-origin request
or a signed Studio bearer token and a matching `x-tenant-id`. Team API keys are denied.

POST the Studio create payload to `/api/v2/documenso/byo-hsm` with a unique
`Idempotency-Key` and an owned envelope ID. Retry the same payload with the same key
after a network error. PATCH the returned ID with `expectedVersion`. On a conflict,
refresh before retrying. Use `Accept: text/event-stream` on the record's `/events`
path and resume with the last committed version in `Last-Event-ID`. DELETE requires
a quoted version in `If-Match`. A deleted record cannot be replayed as a fresh charge.

Use an owned draft. Creation hashes the supplied UTF-8 chunks incrementally.
`PREPARED` stores the digest and key reference. PATCH with
`{"status":"TIMESTAMP_REQUESTED","expectedVersion":1}`. Configure
`DOCUMENSO_HSM_TRUST` as JSON mapping tenant ID to provider to key reference to
public PEM. Configure `DOCUMENSO_TSA_CA_FILE` with the trusted TSA CA bundle path
and install OpenSSL with the ts command. Private keys stay with the provider.

The HSM signs the UTF-8 JSON array used by `verifySealEvidence` in
`core/prod-batch-1/f02_byo_hsm.ts`. Request a DER RFC 3161 response over the SHA-256
digest of the signature bytes. PATCH with `VERIFIED`, the current version and the
base64 `signature` and `timestamp`. Verification checks the pinned signature and
the TSA chain and imprint. Invalid evidence cannot advance the version. Missing
trust configuration returns 503. A caller-supplied TSA URL is never fetched.

Verification covers the supplied chunk digest. Keep document finalization disabled
until the immutable envelope byte stream and HSM transport are connected.
