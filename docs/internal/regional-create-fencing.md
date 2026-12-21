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

## Remaining integration (not implemented)

- Short global org/key admission sharing the namespace with secret/webhook writers;
  operation/raw-adapter-body identity, immutable owner region, conditional generation
  transitions and cross-database recovery. Preserve the KRTX-4610 authorized webhook
  signing-secret replay decision; never make another plaintext credential copy.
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
and the global secret/webhook namespace remain unchanged.
