# Regional create fence foundation (KRTX-5890)

The protocol now has a **restricted off-default public native canary** (KRTX-5898)
outlined below. It is not completed all-create idempotency. Runner and compat
creates do not use the fence. Do not claim all-create or Production acceptance.

## Regional transaction contract

`regional_create_generations` retains one row per opaque
`(org_id, operation_id, generation)` in the owning regional database. The global
coordinator must assign a unique operation identity and positive generation;
this module does not allocate generations or authorize their advancement.

1. `initializeRegionalCreate` inserts an open row without overwriting an existing
   row. Initialization is a separately committed operation, before dispatching a
   worker. Missing fences are refused by the worker.
2. The worker awaits `lockRegionalCreate` on its **resource transaction** before
   any resource or command write. Closed means refusal. A resource pointer means
   recover the original, never create again, including if that resource was deleted.
3. The worker writes resource and command rows and `recordRegionalCreate` on
   that same connection/transaction, **before** its terminal COMMIT. The pointer
   cannot overwrite an existing pointer. A rollback removes the pointer with the
   resource. Do not place it after `enqueueSpawnAndCommit` or in a commit tail.
4. `closeRegionalCreate` owns a short transaction. Its upsert takes the same row
   lock, waits through the worker's COMMIT or rollback, and preserves any committed
   resource pointer. If initialization has not arrived, close inserts a permanently
   closed tombstone. Late initialization cannot reopen it.
5. Only a **resolved, acknowledged closure transaction** is proof permitting the
   coordinator to consider advancing. Timeout, disconnect, or lost acknowledgement
   is unknown, never closed-empty. Retry closure for the exact identity against
   the same owning regional database. No unlocked absence read or replica fallback.

The global database transaction must not remain open around regional work as if
both commits were atomic. The regional pointer is resource identity only, not the
original outward response. Durability/failover guarantees still depend on the
owning database's configured durability/replication; no new RPO claim is made.

## Retention and deletion

Fence identities have no 24-hour TTL, resource FK, org FK or cascade. Public
response retention and fencing retention are different concerns. A paused old
worker may still resume after a response expires or an object is removed.
Ordinary org erasure does not remove this operational tombstone (see the retained
records list in `orgErasure.ts`). It contains only opaque org/operation/resource
IDs, generation and closure time: no request body, raw idempotency key, response,
credential or plaintext secret. Do not add a cleanup job until a separate durable
retirement barrier proves no old writer can resume. These primitives do not
replace the existing org-auth/erasure checks at the future request boundary.

## Verified local boundary

`regionalCreateFence.int.test.ts` uses real PostgreSQL and separate clients in
both prepared-statement modes. A representative caller runs through the actual
`pipelinedTransaction` adapter with generation `1n` and `2n`, distinct org and
operation IDs, committed/deleted resource IDs, and missing/closed rows. It proves
closure contention before and **during terminal COMMIT**, deferred constraint
rollback, duplicate recovery, pointer-overwrite refusal, closure timeout, and
application-return acknowledgement loss after actual database commits. The latter
is not a simulated wire-level dropped reply. No production host is involved.

## Global coordinator foundation (KRTX-5895 first slice)

`globalRegionalCreate.ts` admits the restricted native canary below. Runner
and compat creates still do not call it. This does not complete KRTX-5895,
KRTX-5890 or KRTX-5887 all-create acceptance.

It reserves the existing GLOBAL `webhook_create_receipts` org/key namespace
under the deployed webhook org lock. Each admission retains the supplied
operation and raw-adapter fingerprint, an opaque operation identity, a positive
generation and immutable owner region. The restricted native caller resolves
placement and hashes its original adapter input before admission; other writers
still need their own integration. Empty
legacy resource/response columns denote unfinished work, never an outward answer.
Existing secret/webhook lookups refuse these reservations even after 24 hours;
legacy global-only receipts retain their original atomic create and expiry rules.

Admission commits before regional work. Finalization accepts only the expected
identity in active state and retains the original safe public response and status.
It is not a preparation lease: multiple pending callers must recover the same
regional generation, not repeat runner/cache/build/root-volume effects. Do not
store bearer tokens or plaintext credentials in its response.

Closure first commits closing globally, then resolves the stored owner's
authoritative database and awaits `closeRegionalCreate`, then conditionally
publishes closed. The global org lock/transaction is not held during regional
work. Failed/lost acknowledgements leave the generation unavailable for reuse;
retry exactly that identity and owner. A closed-empty generation may advance
only after the original 24 hours **and** an explicit preparation-retirement
callback acknowledges the same identity. The fixture has no preparation effects;
public callers must implement that durable barrier, not copy its no-op. Any
resource pointer, including one previously
finalized globally but missing regionally, refuses automatic reuse and requires
explicit reconciliation. A delayed closer/finalizer cannot overwrite a newer
identity. This deliberately fails closed: route-specific preparation cleanup,
committed-result reconciliation and permission to retire that evidence are not
implemented here.

The existing hourly home-region sweep now expires coordinator response payloads
without deleting their identities. It still deletes ordinary global receipts.
An expired coordinator is never replayed; reconciliation is required. Org erasure
now closes the restricted native generations before deleting global receipts,
as described below. Regional tombstones are permanent.

`globalRegionalCreate.int.test.ts` uses a migrated global PostgreSQL database and
two independent regional databases, one per prepared-statement mode. Its caller
uses the actual `pipelinedTransaction` adapter with generation 1 and 2, different
owners/orgs/raw fingerprints, terminal resource commit, closure contention,
failed global closure commit and application-return acknowledgement loss.
`globalCreates.idempotency.int.test.ts` also drives the real secret/webhook routes
against expired reservations; reverting the lookup guard returns 500 instead of
422 under the coordinator constraint (and 201 before that additional constraint). These are local protocol proofs, not native/runner/compat HTTP or wire-level
fault-injection proofs. No Staging/Production activity or acceptance is claimed.

## Remaining integration (not implemented)

- Extend the restricted native admission to all writers, including expiry closure and
  committed/preparation reconciliation before reuse; capture raw-adapter identity
  and resolve immutable owner placement at the real route. Preserve the KRTX-4610
  authorized webhook signing-secret replay decision; never make another plaintext
  credential copy.
- Resolve explicit/template/volume-inferred routing without pinning to ingress;
  forward winning context across native and both compat entry points, including
  E2B's direct-host dispatch.
- Arbitrate before runner budget/cache leases, inline builds and root-volume effects;
  durably recover those effects. Integrate the fence before native resource/command
  inserts and the terminal COMMIT in `hostCommandPolicy.ts`.
- Persist/recover original outward status and response after runner augmentation or
  Daytona/E2B mapping. Avoid E2B retry cleanup of the original sandbox; do not extend
  or transfer actor-bound token authority on replay.
- Close/reconcile the old region before 24-hour key reuse, and enforce monotone
  generation advancement in the global coordinator. Existing old writers must be
  drained before rollout. New public behavior must ship off by default.
- Extend the native real-route multi-database HTTP regressions and registered
  dynamic check to the remaining writers, and obtain broad Dev proof/media.
  Restricted native proof below does not satisfy all-create acceptance.

Alternate callers inspected: native collection create and API runner wrapper,
compat shared `sandboxService`/dispatch, Daytona/E2B, apps deployment's keyed loopback,
agent provisioning, browser service and GitHub runner controller. Trusted loopbacks
retain their actor-local contract; HTTP callers cannot set the in-process binding.
All compatible global receipt writers and janitors must be rolled out and old
writers drained fleet-wide before a public route is enabled.

## Restricted native canary (KRTX-5898 first route slice)

`flags.regional_create_idempotency` defaults false. The per-org
`regionalCreateIdempotency` override is independent of the existing global-only
flag. Fresh supported requests are public keyed `POST /v1/sandboxes` with an
explicit ready template ID, optional name/size/region, microvm runtime and no
wait. A positive raw field allowlist excludes runner/image/default-template,
mount/root/profile/env/secrets/exposure/scratch inputs and query variants. Under
the grant, unsupported keyed requests and keyed Daytona/E2B creates are refused
before preparation. Both E2B aliases/direct-host handler share that refusal;
there is no vendor token replay or cleanup change. Headerless requests and
trusted in-process callers retain their existing contract.

The original adapter JSON is fingerprinted before normalization. Explicit or
template-inferred placement routes the original request to its owner. Global
admission records that owner; pending retries use the stored owner even if the
template moves. Local legacy actor receipts refuse fresh admission, never become
another generation. The canary forces capacity/admission inside the native
resource transaction, does not claim a warm pool, request template replication,
bump template recency, evict pooled browsers or prepare persistent resources.
It awaits the regional generation lock before native scheduling/writes. Its
resource pointer and safe original 201 response commit before terminal command
COMMIT. The original safe response uses the existing regional sandbox receipt
under an operation/generation actor identity; no new credential copy or schema
is needed. Recovery rechecks org-wide sandbox authority and object ownership,
returns the original status/body, and never reconstructs from mutable state.
Deleted originals return 409; no corpse-key recreation. Global finalization
failure returns an already-committed regional result only after an authoritative
read confirms the same unexpired active/complete identity. Closing, closed,
expired or unreadable identities fail closed. A retry can finish finalization
later. This is application-return acknowledgement-loss coverage, not a claim
of wire-level fault injection.

Expired or closing/closed identities return 409 reconciliation-required. This
slice deliberately does **not** recycle committed or empty public keys after
24 hours. The existing regional/global payload sweep remains 24 hours; fence
identities remain permanent. Late global finalization cannot repopulate an
expired response. Disable stops fresh admission but native/compat/global writers
still refuse or recover existing reservations instead of falling back.

Erasure first checks authoritative archived admission under the shared global
org lock, then resolves each stored owner through its authoritative control
plane: a local owner closes its own database directly, and a foreign owner
must answer `POST /internal/regional-creates/close` with an admin credential
over the peer origin (`regionalCreateClosure.ts`). The owner awaits the same
regional resource lock as create and returns the committed resource pointer; a
misdirected peer is refused rather than writing a tombstone in another region.
Only that acknowledged closure publishes global `closed`. A failed or lost
acknowledgement aborts the pass and leaves the receipt `closing`, never
closed-empty or reusable; retrying the exact identity is safe. No global
transaction spans the regional closure. The barrier only retires this
preparation-free sandbox operation; future adapter protocols must implement
their own durable preparation retirement.

### Cutover and rollback (not performed by this PR)

Do not enable on an active tenant/fleet merely because its new build is present.
Deploy compatible writers/janitors everywhere, drain all older processes and
pause **all legacy keyed sandbox writers** for a full 24-hour receipt window,
including internal legacy writers that could share public keys. Verify each
region's writer/drain state and no resumable older process; the local legacy
receipt check is defense in depth, not a cross-region cutover proof. Start only
with a fresh synthetic org or an org with that documented barrier. This is an
operator prerequisite, not a claim that the source can infer fleet drain.

After that barrier, the exact grant call for each selected Kortix org is:
`PATCH /internal/admin/org-overrides/<org-id>` with
`{"set":{"regionalCreateIdempotency":true}}`. A person performs Production
enablement. Disable with the same call setting false; keep compatible builds,
keyring keys and coordinator/fence tables in place. Never roll back past a build
that understands permanent reservations while any can resume. A code revert is
not permission to erase fences. No Staging/Production activity was performed.

### Route proof

- `api/sandboxes.fenced-create.int.test.ts`: real native handler/PostgreSQL,
  distinct actors/orgs, concurrency, immutable response, changed ignored raw
  field, disabled recovery, deleted originals, ambiguous regional/global return,
  expiry refusal, archived admission, actual erasure lock contention,
  legacy-enable cutover refusal, Apps loopback preservation and body cap.
- `api/sandboxes.fenced-regions.int.test.ts`: authenticated real HTTP through two
  CP processes, a global DB and two independently migrated regional DBs; explicit
  and template-inferred owner, different actors/ingresses, one command/object per
  key, zero objects in the wrong region. Synthetic hosts do not execute VMs.
- `regionalCreateClosure.int.test.ts`: real HTTP to two owner control-plane
  processes and PostgreSQL; wrong credential, wrong-region peer, resource-lock
  contention, repeated closure, and home erasure waiting on an unavailable
  owner before retry.
- `verify/giga/checks_regional_create_closure.py` registers
  `lifecycle.regional_create_closure_auth`; it refuses anonymous, invalid and
  misdirected closure calls without writing a fence and never enables a target.
- `verify/giga/checks_regional_create_idempotency.py` registers
  `lifecycle.regional_create_idempotency`. It never enables a target, requires
  explicit template ID and `meta.regional_create_idempotency_enabled` after the
  cutover barrier, and deletes only its created sandbox. Local HTTP run proves
  original 201/body replay, changed raw field 422 and one object per key.

Still unfinished: durable runner/cache/build/root preparations; native volume
inference; Daytona/E2B outward result/token recovery; public expiry/reuse and
committed-pointer reconciliation; broad all-create dynamic/Dev acceptance.
These remain follow-up scope, not completed by this restricted canary.
