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
- **Prerequisite:** the boundary set, and standing for at least a full deploy
  window. The refusal enforces both.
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

## Known gap: a transition whose settlement is deferred or fails

Convergence cannot wait on billing -- a sandbox wedged in a transient state costs
far more than its residual -- so a lifecycle transition proceeds even when its
settlement defers (the ledger dedup guard is not enforcing) or throws. The
watermark is left where it was, so the interval is still owed; but once the
sandbox starts again its `started_at` is re-stamped and the compute base is
floored past it, and nothing will come back for those seconds.

**Nothing durably records the transition facts for a later retry.** Doing that
means a queue with its own delivery semantics on the money path, and it is not
something to add quietly inside a hardening change.

What exists instead is loudness: both cases are logged at error level naming the
sandbox, and counted in `platinum_billing_transition_settlement_losses{kind=}`.
A counter that only ever climbs is the honest way to surface a loss this code
does not prevent. The condition that causes the deferring variant -- a missing
hand-lane index -- is then a minutes-long fix rather than something discovered
in a reconciliation months later.

Scale: bounded by `MAX_SAMPLE_SECS` (15 minutes) per affected sandbox, and only
while the guard is broken.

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
