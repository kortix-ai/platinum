# Billing rollout — internal runbook

Internal. Not published to the docs site, its search index, `/llms*.txt` or the
Ask-AI corpus (see `apps/web/docs-site-exclude.txt`).

**This document plans a rollout. It does not perform one.** Nothing in the PR it
ships with enables billing, changes a price, sets a coverage boundary, alters a
deployed runtime mode, or deletes anything.

## The stages, and what each one is allowed to assume

Each stage lists its prerequisites, the evidence that it worked, the conditions
that stop it, and how to get back. A stage may not begin because the previous
one "looked fine"; it begins on its evidence.

### 1. Deploy migrations and code

- **Prerequisite:** both migration lanes applied. `apps/api/drizzle/migrations`
  runs from `bun run db:migrate`; `apps/api/migrations/*.sql` is hand-applied
  with psql and **`db:migrate` does not run it**. The ledger dedup key and the
  watermark fillfactor both live in the hand lane.
- **Evidence:** `bun run db:gen` reports no drift; the migration-chain test
  passes; `credit_ledger_idempotency_key_key` reports `indisunique`,
  `indisready` and `indisvalid` all true; `sandbox_billing_watermark` reports
  `fillfactor=50` in `reloptions`.
- **Stop if:** the dedup key is absent or not ready. Every settlement debit path
  now refuses in that state rather than risking a double charge, so the symptom
  is metering that defers, not money that moves twice — but it means the hand
  lane did not run.
- **Rollback:** ordinary code rollback. The schema is expand-only and the
  previous build ignores the new columns.

### 2. Fleet compatibility and drain

- **Prerequisite:** every control-plane process on the new build. The sampler
  runs under a single leader lease, but the stop and delete flushes run on
  whichever process served the request.
- **Evidence:** `GET /internal/admin/billing/cutover` reports no
  `writer_not_upgraded` blocker. That check reads append-only evidence — a
  metered row with no segment covering it — because the per-row stamp it
  replaced is overwritten within a cycle and excluded once a sandbox is
  finalized.
- **Stop if:** any uncovered rows. Finish the rollout; do not proceed on the
  theory that the remaining process is idle.
- **Known limit, stated plainly:** this is evidence, not proof. A process that
  is up, old and idle writes nothing, so there is nothing to observe. The
  sentinel in stage 4 is what catches it if it wakes later.

### 3. Dual mode, for a bounded period

- **Action:** `billing.write_mode = 'dual'`. Both representations are written;
  only the rows are read.
- **Prerequisite:** stage 2 clean.
- **Evidence:** `reconcileSegments` reports zero drift over the period. Parity
  is exact by construction while both are written — segment quantities are
  folded from the very rows the same transaction inserts — so any difference is
  a fold bug, not rounding.
- **Duration:** long enough to cover at least one of every discontinuity the
  writer closes on: a stop, a resume, a resize, a price change, a month
  rollover, and a control-plane restart. A month rollover is the long pole.
- **Stop if:** any `segment_drift` finding. Do not proceed; the cutover makes
  the wrong number the only number.
- **Rollback:** back to `events`. Free at this stage — nothing reads segments.

### 4. Reader cutover

- **Action:** the cutover action (admin route or `scripts/billing-cutover.ts`).
  Dry run first; it prints the blockers and changes nothing without `--commit`.
- **What it does, in one transaction:** fence every watermark, close every open
  segment, then stamp the boundary — in that order, with the boundary read last
  and on the millisecond grid. Any other order double-counts.
- **Evidence:** `verifyCutover().straddling` is 0, and stays 0 on the following
  cycles. `platinum_billing_cutover_boundary_set` is 1;
  `platinum_billing_uncovered_rows` and `platinum_billing_straddling_segments`
  are 0. Customer usage totals unchanged across the flip — measured on a rig at
  23,302,385.8 micro-dollars either side, drift 0.
- **Stop if:** uncovered rows appear afterwards. That is an old build settling
  above the boundary: its rows are counted by no reader while its wallet is
  still debited. The sentinel raises `billing_uncovered_usage` within one tick.
- **Rollback:** move the boundary forward again (a second cutover). Safe **only
  while the mode is still `dual`**, because the raw rows for the gap still
  exist.

### 5. Accumulators only

- **Action:** `billing.write_mode = 'accumulators'`. The per-minute rows stop.
- **Prerequisite:** four conditions, all enforced by the refusal, all evaluated
  inside the transaction that holds the billing-config lock and performs the
  write — so none of them can go stale between the check and the switch. There is
  **no longer a 24-hour wait**; the wait was a proxy for these, and a weak one.

  | check | what it requires | if it fails |
  |---|---|---|
  | `boundary_reached` | the compact-read boundary has actually arrived, by the database clock | wait the stated number of seconds and retry — the cutover stamps it ~120s ahead on purpose |
  | `fence_armed` | `trg_billing_refuse_unstamped_settlement` exists on `sandbox_billing_watermark`, is BEFORE UPDATE FOR EACH ROW, and is `ENABLE ALWAYS` | apply migrations 0082–0085 |
  | `fence_live` | an unstamped advance is *actually attempted and refused* on the compute arm, the storage arm, and the storage arm from NULL — and a **stamped** advance still succeeds | do not activate; the fence is present but not discriminating |
  | `stamping` | segment-writing settlements seen recently on every arm that has work; an arm with nothing to settle passes **vacuously and says so** | confirm the sampler leader is settling, wait one cycle, retry |

  Ahead of those, the existing `writer_fenced` check refuses if the database has
  fenced any settlement in the last 30 minutes — a live incompatible writer
  outranks an unproven one, so it is reported first.

- **What this does and does not claim.** It does not claim no stale process
  exists; nothing can, and the wait did not either. It claims the *outcome* is
  removed rather than made unlikely: an unstamped settlement is refused, so no
  watermark moves and no wallet is debited, the interval stays owed and the next
  compatible settlement bills it in full, and an evidence row names the process
  to drain. For a process that is up, old and idle, both the wait and the fence
  are blind — but only the fence is still there when it wakes up and settles.
- **Bounded cost, not an observation window.** Nothing here asks you to wait a
  fixed period. `stamping` needs one settlement per working arm, which at the 60s
  sampler cadence is a minute, not a day.
- **THIS IS THE POINT OF NO RETURN FOR A SIMPLE ROLLBACK.** From here the raw
  uptime rows are no longer written, so reverting the readers to them reports
  zero for everything above the boundary. Reverting after this requires
  restoring the mode AND accepting that the interval in between exists only as
  segments.
- **Stop if:** any reconciliation finding, or any gap in the sentinel.

### 6. Storage metering

- Independent of the above and separately gated by `flags.bill_storage`, which
  defaults off. Turning it on starts charging for disk on running **and stopped**
  sandboxes. That is a pricing decision, not a rollout step, and it is not
  authorised by this work.

### 7. Charging

- `flags.billing_enforced` plus the org allowlist. Pilot on internal orgs first,
  then a bounded allowlist, then broadly. Each step is a separate decision with
  its own approval.

### 8. Historical archival

- Only after stage 4 is stable. Below the boundary the raw rows are still the
  record; above it they are not.
- `scripts/billing-archive.ts` is dry-run by default and requires `--delete`,
  `--yes` and an environment variable together. Receipts and the ledger are
  export-only and are never deletable.
- **Deleting rows does not return filesystem space.** Space is reclaimed by
  vacuum, and reclaiming it to the operating system needs a rewrite that takes
  an exclusive lock. Plan a window; do not assume a delete shrinks the disk.
- No retention cutoff is chosen here. That is a product decision.

## GPU prices

The table is `pricing.gpu_hour_micros` in `BILLING_POLICY` (`apps/api/src/config.ts`).

- **To change a price:** append a whole table with a `from` later than the
  moment the deploy is live on every control plane. Never edit or remove one.
  Time is charged at the table in force when it was used: a settlement that
  crosses `from` is split there, on a whole second. A control plane that does
  not have the table yet settles past `from` at the old price, and nothing
  corrects that afterwards.
- **Minimum version:** once any GPU price has been above 0, never run a control
  plane older than the one that added `from`. Setting the price to 0 does not
  lift this, because what was already charged is still read. Older code:
  - prices a `gpu_model` that is a name (`h100`, a host with several boards of
    one type) at the default;
  - multiplies a `gpu` row's GPU-seconds by the price per hour ($10,800 for $3);
  - leaves the GPU part out of priced segments, in usage and in spend limits;
  - extends an open priced segment and ignores its frozen GPU price.
- **Required before the first price above 0: an activation guard. Not built.**
  Today only this page enforces the minimum version. It needs three parts:
  - the deploy workflow records that the whole fleet can read GPU prices, after
    its per-node SHA check has passed;
  - a rate above 0 is refused while that is not recorded;
  - from then on the workflow refuses to deploy anything below that version.
- **To stop charging:** append a table of zeros. Open priced segments close at
  that instant, and earlier time still reads at what it was charged.
- **To go below the minimum version** a data migration has to come first: close
  the open segments with a `gpu_price_micros`, and rewrite the `gpu` rows and
  the priced segments into something the older code reads correctly. Nobody has
  written it.
- **Growth:** in `events` and `dual` a priced GPU sandbox writes one more
  `billing_events` row per minute while it runs: 1,440 a day, 144,000 a day for
  100 of them. Nothing removes them by itself (`billingArchive.ts` is run by
  hand, and needs a cutoff). `accumulators` writes none, so price GPUs there.

## Known gap: a settlement that defers or throws is not retried

Convergence cannot wait on billing -- a sandbox wedged in a transient state costs
far more than its residual -- so a lifecycle transition proceeds even when its
settlement defers (the ledger dedup guard is not enforcing) or throws. The
watermark is left unmoved, so the interval is still owed, and **nothing ever
comes back for it.**

**A correction to an earlier version of this note.** It said the residual becomes
*unreachable* once the sandbox restarts, because a restart re-stamps
`started_at`. That is wrong. The `started_at` clamp lives in `computeSampleSecs`
and only the SAMPLER applies it; `finalizeInterval` measures from the watermark
with no such clamp. Measured directly:

```
replay BEFORE a restart: compute=300s storage=300s micros=16920
replay AFTER  a restart: compute=300s storage=300s micros=16920
```

So the true statement is narrower: the **sampler** will never pick those seconds
up, because it clamps past them, and nothing else retries. They are lost for want
of a retry, not because they stopped being recoverable.

### Why there is no retry queue

Sized before it was built, and the number is the argument:

- A deferral requires enforcement to be ON for the org. When the dedup guard is
  broken the **sampler also stops fleet-wide** and forfeits up to
  `MAX_SAMPLE_SECS` (15 minutes) for **every running sandbox**. That accepted
  loss dwarfs this one, and it is already listed above as blocking a rollout.
- Per event at shipped prices: roughly $0.03 for a 2 vCPU / 4 GiB box, $0.19 for
  8 / 32. Transitions of this kind occurred **once in thirty days** on a
  representative database.

And a replay carries risks the loss does not:

- It resolves **prices and enforcement at replay time**, so an old interval can be
  charged at a new price, or to an org that became enforced in between.
- Only one of the six transition call sites runs inside a transaction, so the
  queue row cannot be written atomically with the transition at the other five.
- It would cover 7 of the 11 flush sites at best -- and a queue that misses the
  stop completion implies losses are zero when they are not.
- Deriving the work from watermark state instead (no new table) is worse:
  `stopped_at` is stamped from non-compute states too, so a failed restart
  (`starting` -> `failed-start`) would bill compute for a box that **never ran**,
  in normal operation with no outage at all.

### What was done instead

- **A flush refuses to settle a sandbox whose row is gone.** The watermark has no
  foreign key to `sandboxes` (deliberately -- usage must outlive its sandbox) and
  the hard purge leaves it behind, so any stale id would settle and debit a
  ghost. Four such orphans existed on a live rig. The reconciler now closes them
  out by stamping `finalized_at`, never by deleting: the row carries lifetime
  totals and org attribution.
- **Every flush site now counts a deferral**, through one shared helper rather
  than one site out of seven. `platinum_billing_transition_settlement_losses{kind=}`
  therefore measures what it claims to.

A counter that only climbs is the honest way to surface a loss this code does not
prevent, and the condition behind the deferring variant -- a missing hand-lane
index -- is a minutes-long fix rather than a discovery in a later reconciliation.

## What blocks a rollout outright

- The ledger dedup key not enforcing.
- Any `segment_drift` finding.
- Any uncovered metered rows.
- Any straddling segment.
- A segment invariant breach.

## Diagnosis

| Symptom | Look at | Likely cause |
|---|---|---|
| `billing_uncovered_usage` firing | `GET /internal/admin/billing/cutover` | an old build settling above the boundary |
| `billing_boundary_straddle` firing | `verifyCutover()` | a segment absorbed settlements from both sides |
| `segment_drift` in the pre-flight | `GET /internal/admin/billing/reconcile` | the fold disagrees with the rows |
| settlements deferring, nothing billed | the hand migration lane | the dedup key is missing or not ready |
| `transition_settlement_losses` climbing | the hand migration lane | the dedup key is missing, so transitions defer unsettled |
| watermark HOT ratio falling | `scripts/billing-bench.ts` | an index was added on a column a settlement writes |
