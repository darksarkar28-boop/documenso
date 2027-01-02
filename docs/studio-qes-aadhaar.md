# QES and Aadhaar provider evidence

This opt-in Studio API is for envelope owners who are also organisation administrators.
Enable `R33-F01` in `DOCUMENSO_PROD_FEATURES` and list the organisation ID in
`DOCUMENSO_PROD_TENANTS_R33_F01`. To disable access, remove the tenant and restart the service.
Retain audit and usage rows. Use an administrator session with a same-origin request
or a signed Studio bearer token and a matching `x-tenant-id`. Team API keys are denied.

POST the Studio create payload to `/api/v2/documenso/qes-aadhaar` with a unique
`Idempotency-Key` and an owned envelope ID. Retry the same payload with the same key
after a network error. PATCH the returned ID with `expectedVersion`. On a conflict,
refresh before retrying. Use `Accept: text/event-stream` on the record's `/events`
path and resume with the last committed version in `Last-Event-ID`. DELETE requires
a quoted version in `If-Match`. A deleted record cannot be replayed as a fresh charge.

Use a pending document and its active signer email. A create compiles the provider
DAG. PATCH with `{"status":"CHALLENGE_REQUESTED","expectedVersion":1}`. The request
does not attest to a completed challenge. Configure `DOCUMENSO_QES_TRUST` as a JSON
object mapping tenant IDs to provider names to pinned Ed25519 public PEMs.
For each step, an authenticated provider bridge signs the exact bytes from
`signingChallenge` in `core/prod-batch-1/f01_qes_aadhaar.ts` after authenticating the
signer. Supply `SIGNED`, the transaction ID as `providerTransactionId`, and a
`proofs` array with one `stepId` and base64 `signature` per step. The identities,
document digest, checkpoint, previous audit checksum and version are bound to the proof.

This records bridge evidence. It does not itself issue an OTP or embed a qualified
signature in the PDF. Keep signing rollout disabled until provider dispatch and
final PDF validation are connected. A missing provider key returns 503.
