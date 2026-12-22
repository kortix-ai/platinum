# Regional create fence foundation (KRTX-5890)

This is an **internal, unused protocol primitive**, not completed object-create
idempotency. No HTTP, runner, compat, secret or webhook writer calls it. There
is no enable switch: the existing public behavior is unchanged. Do not enable
org-wide regional creates from this build or claim Production acceptance.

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

`globalRegionalCreate.ts` is also an **internal, unused** protocol. No HTTP,
runner or compat create route calls it. This is not the public regional-create
integration and does not complete KRTX-5895, KRTX-5890 or KRTX-5887 all-create
acceptance. There is still no public enable switch.

It reserves the existing GLOBAL `webhook_create_receipts` org/key namespace
under the deployed webhook org lock. Each admission retains the supplied
operation and raw-adapter fingerprint, an opaque operation identity, a positive
generation and immutable owner region. Callers must resolve placement and hash
the original adapter input before calling; neither is implemented here. Empty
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
still deletes global receipts as before; public integration must add its in-flight
barrier before any route uses these primitives. Regional tombstones are permanent.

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

- Wire the unused global admission into all writers, including expiry closure and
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
- Real-route multi-database HTTP regressions, registered dynamic check, Dev proof
  and media/evidence. This foundation has no HTTP surface to demonstrate and does
  not satisfy those all-create acceptance criteria.

Alternate callers inspected: native collection create and API runner wrapper,
compat shared `sandboxService`/dispatch, Daytona/E2B, apps deployment's keyed loopback,
agent provisioning, browser service and GitHub runner controller. None imports
these primitives in this build. The existing actor-scoped sandbox receipt contract
and the global secret/webhook namespace remain unchanged. All compatible global receipt writers and janitors must be
rolled out and old writers drained fleet-wide before a public route is enabled.
