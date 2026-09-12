# Compact billing usage — internal notes

Internal. Not published to the docs site, its search index, `/llms*.txt` or the
Ask-AI corpus (see `apps/web/docs-site-exclude.txt`).

## The problem

`billing_events` gets one immutable row per resource dimension per sandbox per
60-second cycle. Row count is therefore a function of **time**, not of activity:
a fleet that does nothing at all still writes rows at a constant rate, and a
stopped sandbox whose disk has not changed in a month writes 1,440 rows a day
saying so.

Measured on an isolated rig seeded to 700 sandboxes (105 running, 595 stopped
with disks) — the shape a real fleet has:

| | measured |
|---|---|
| rows per cycle | 910 (105 x cpu+ram, 700 x storage) |
| rows per day | 1,310,400 |
| bytes per day | ~434 MB heap + indexes |
| one org, 30-day rollup | 310 ms, 83,538 shared buffers (~650 MB of I/O) to return 3 rows |

Every read is a scan over that, which is why the two worst reader shapes were
already at 616 ms p95 on 3.9 M rows.

## The representation

`billing_usage_segments`. One open row per **(sandbox, resource)**, extended in
place by every settlement, closed at every billing discontinuity.

`bill_state` names the resource — `'compute'` (cpu+ram) or `'storage'` — and NOT
a lifecycle state. This is the one structural decision worth defending: compute
and storage are billed against two independent watermarks that legitimately
diverge (a stopped sandbox bills storage and no compute; on resume compute
restarts from `max(anchor, started_at)` while storage restarts from its own
anchor). One row covering both cannot be uniform for both at once, so
apportioning it would be arithmetic over a span that was never true of either.
A running sandbox therefore has two open rows; a stopped one has one; and a disk
that is stopped and started repeatedly stays a single row across all of it,
which is the dominant population.

### The contract

Quantities are accumulated by the settlements that moved the watermark. The span
is metadata. Apportioning a segment across a window is exact only if accrual was
uniform across it, so the writer closes at every discontinuity: stop, resume
whose base moved, resize, price change, month rollover, flag change, terminal
flush, re-anchor, and an interval that hit `MAX_SAMPLE_SECS`.

That last one is the discontinuity with no other signal — a control-plane outage
longer than the cap bills less wall-clock than it spans, and no state change
marks it. A capped settlement is isolated into its own segment, opened and closed
by that one settlement.

Apportionment is **by span**:

```
effective_end = COALESCE(ended_at, settled_through)     -- never now()
span          = effective_end - started_at
share         = overlap / span
```

and `billed_secs` is a two-sided **uniformity bound**, not an equality:

```
uniform  iff  span > 0
         and  close_reason is not 'cap'
         and  0 <= span - billed_secs <= settle_count
```

A row failing it is attributed wholesale at `effective_end`, exactly the way a
raw row is attributed wholesale at its `ts`.

### Why a bound and not an equality

`boundedSecs` floors each interval to whole seconds while the watermark advances
to the full sample instant, so **every settlement discards a sub-second
remainder**. A segment fed by N settlements is therefore short of its span by up
to N seconds, and the equality the original schema comment asserted
(`billed_secs == ended_at - started_at`) would have failed on every segment ever
written.

This is a real, pre-existing under-bill and it makes charges mildly
cadence-dependent. **Fixing it would raise every customer's bill, so it is a
pricing decision and is deliberately not made here.** The size of it depends on
how long a sweep takes and should be measured from existing rows rather than
quoted from a formula.

Apportioning by span rather than by `billed_secs` means this representation
neither depends on that behaviour nor entrenches it: change the watermark advance
later and the bound simply tightens toward zero. Apportioning by `billed_secs`
would have been strictly worse — the shares would sum to more than one, so every
window would report seconds that were never billed.

Two writer invariants the bound rests on are CHECK constraints, because they
cannot be verified by reading the writer later:

- `ended_at IS NULL OR ended_at = settled_through` — a segment ends where it last
  **billed**, never at the instant something was noticed. Closing at the event
  instant stretches the span over unbilled seconds and leaves the next segment
  starting before its own first base, which passes a one-sided bound while
  apportioning at several times the true rate.
- `billed_secs <= span` — a theorem under continuity, so a violation is proof the
  continuity rule was broken.

## Exactly-once

Segments are written only by the transaction that won the watermark
compare-and-swap, so exactly-once is inherited rather than re-argued. A losing
settlement writes no rows, no accrual and no segment. A retry after an unknown
COMMIT re-reads the watermark, finds it moved, matches zero rows and writes
nothing.

The insert carries **no** `ON CONFLICT DO NOTHING`, against what the table
comment originally required. Under that fence a duplicate cannot happen, so if
one does it is a fence bug — and `DO NOTHING` would respond by keeping the
watermark advance while discarding the evidence, leaving the watermark past
seconds recorded in no segment. Raising rolls the batch back, which the sampler
already treats as billed-next-cycle. The two unique indexes and the row-count
assertions exist to turn a fence bug into a rollback instead of a corruption.

Segment version is derived from the fence: a settlement bumps `open_ver` exactly
once under a claim it had to win and opens at most one segment per resource, so
`(won open_ver, resource)` is unique per sandbox by construction. `MAX(version)+1`
would have been read-then-write with no atomicity — the same defect the watermark
was introduced to fix.

## Storage and churn — stated honestly

Row growth becomes activity-driven. Update churn does **not** disappear: every
settlement is an UPDATE, so a mostly-stopped fleet still does roughly one update
per open row per cycle. That is the same order as the rows it replaces. What
changes is where the tuple versions go.

None of the accumulated columns is indexed, so the update is HOT-eligible — but
HOT also needs free space on the same page. At the default fillfactor of 100 a
freshly filled page has none and the first update of every row goes off-page:
non-HOT, new index entries, heap growth that scales with cycles. That is exactly
the time-driven growth this table exists to remove, reintroduced by a default.
Hence `fillfactor = 50`, applied while the table is empty so it governs every
page from the first.

**No index may ever include `settled_through`, `settle_count`, `billed_secs`, or
any accumulated column** — not as a key, not as an INCLUDE, not as a
partial-index predicate. Indexing one of them turns every settlement update
non-HOT.

This does not claim constant storage. It claims: rows stop being a function of
time, and the per-cycle updates stay on-page. Both are measured below.

## Modes and rollout

`billing.write_mode` is unchanged: `disabled | events | dual | accumulators`, and
the default stays `events`. `billing.compact_read_from` (C) is the coverage
boundary and defaults to unset, so **deploying this changes no write and no
read.**

1. `dual` — both representations written, segments read by nobody. Parity is
   exact, not within a tolerance, because segment quantities are folded from the
   very rows the same transaction inserts rather than re-metered from the shape.
2. Cutover — sets C. One transaction, one clock: close every open segment (which
   puts them all below C), bump every `open_ver` (so anything in flight loses its
   claim and retries above C), record C. Preconditions are checked and reported
   as a list.
3. `accumulators` — the per-minute rows stop.

Rollback: while C is set and the mode is `dual`, raw rows are still being
written, so the boundary can be moved forward again. Once `accumulators` is
selected that stops being true, which is why it is gated twice.

### Operator sequence

The cutover is exposed two ways — an operator CLI and an admin API — and both
call the same three functions in `billingCutover.ts`, so they can't disagree.

1. **Dry run.** `bun scripts/billing-cutover.ts` (no flags), or
   `GET .../internal/admin/billing/cutover`. Prints every open blocker and the
   current boundary. Changes nothing.
2. **Read every blocker.** Do not proceed while any is open — each one guards a
   real double-count; see "What did not survive" above for what happens when
   they're skipped. Neither the script nor the route accepts a flag to bypass
   them.
3. **Commit.** `bun scripts/billing-cutover.ts --commit`, or
   `POST .../internal/admin/billing/cutover`. Refuses (nonzero exit / 409) if
   any blocker is still open. One transaction: fences every watermark, closes
   every open segment, stamps the boundary.
4. **Verify.** `GET .../internal/admin/billing/cutover/verify` — the script
   also runs this automatically right after a commit. `straddling` must read 0.
   A nonzero count means the cutover did not land cleanly; do not select
   `accumulators` until it does.

## Known limitations

- **Fleet readiness rests on append-only evidence, not on a mutable stamp.**
  `sandbox_billing_watermark.seg_writer_at` is stamped by every settlement that
  writes segments, and it is necessary but badly insufficient on its own, in two
  ways that each hide exactly the case it exists to catch. It is **overwritten**:
  one mutable column on a row rewritten every settlement, so an older process's
  flush at T is erased when the sampler settles that sandbox at T+60s — real
  retention is about a minute, not the window length. And it is **excluded**: a
  check scoped to `finalized_at IS NULL` drops the terminal flush, which is the
  path most likely to run somewhere other than the sampler leader.

  So the gate is coverage of `billing_events`, which is append-only: in `dual`
  every settlement writes rows AND a segment spanning the instant those rows
  carry, so an uptime row with no segment covering its own `ts` is durable proof
  that a process without the writer is still settling. The coverage test is
  **strict** on `started_at` — a genuine settlement's segment always begins
  strictly before its rows' `ts`, while the settlement following an orphaned one
  begins exactly at it, so a non-strict test would let that later span
  retroactively hide the orphan.

  It remains **evidence, not proof**: it can only see processes that actually
  settled. A process that is up, old and idle is invisible to it. The operator
  sequence is still finish the rollout, drain, then check.

  **The 24h deploy-window wait is gone.** It was a proxy for "every process has
  turned over", chosen because no fleet version registry exists, and it was weak
  in both directions: a fleet that rolled in nine minutes waited a day for
  nothing, and a process up for 25 hours satisfied it completely. Its cost was a
  full day of duplicate writes to the hottest table in the system. It is replaced
  by conditions the database enforces rather than estimates — see
  `accumulatorsReadiness`. The idle-old-process case that the wait was kept for is
  invisible to *both*, and the difference is what happens when such a process
  finally settles: the wait had nothing left to say, while the fence refuses the
  settlement, moves no watermark, debits no wallet, leaves the interval owed for
  the next compatible writer, and records a row naming the process to drain.

  **What is now DETECTED after the fact, rather than merely admitted.** The
  failure the sentence above describes — an old process that was idle during the
  pre-flight and picks up work afterwards — is now watched for continuously
  instead of only when someone types the command. `startBoundarySentinel` runs on
  the leader's 60s billing tick, issues no queries at all until
  `billing.compact_read_from` is set, and then checks three things: uptime rows
  **above the boundary** with no segment covering them (the exact shape that old
  process produces), `verifyCutover().straddling`, and the segment invariants.
  Findings surface as zero-cardinality gauges
  (`platinum_billing_cutover_uncovered_rows`,
  `platinum_billing_cutover_straddling_segments`,
  `platinum_billing_segment_invariant_breaches`, and
  `platinum_billing_cutover_sentinel_age_s`, which is how you tell a clean fleet
  from a dead watcher) and as `billing_uncovered_usage` /
  `billing_boundary_straddle` / `billing_segment_invariant` in alert-cron. A
  process that never scanned publishes `-1`, never a `0` it has not earned.

  Measured on a fleet-shaped fixture (700 sandboxes, 60s cadence, 3.02M uptime
  rows, 1,400 segments): 10.6 ms / 0.8 ms / 3.4 ms per tick, the first an index
  scan on `billing_ts_idx` whose row count is a function of the 30-minute window
  and not of the table.

  **Still merely undetectable, and unchanged by any of this:** an old control
  plane that is up and stays idle. It writes nothing, so there is nothing to
  observe. What has changed is only the interval between it starting to write
  and somebody knowing — from "until a human runs the command" to one tick.
- **Rows-vs-segments parity is now a cutover blocker, and is bounded.**
  `reconcileSegments` calls itself the cutover gate and had no caller outside its
  tests, so an operator could pass every pre-flight and cut over with the two
  representations disagreeing — after which the raw rows stop being read and the
  wrong number is the only number. It is now the `segment_drift` blocker and a
  `segments` block on `GET /internal/admin/billing/reconcile`.

  It is bounded to the last **2 accrual months** by default, and the bound is
  applied to BOTH sides, on a UTC month boundary — a segment's `period_start` is
  the UTC month of every raw row folded into it, so the two filters exclude
  exactly the same (org, period) pairs and the comparison stays exact. Anything
  older is not examined; `?periods=` (max 6 on the endpoint) widens it, at a
  measured 1.40 s per 3.02M in-window rows. And it can only answer at all while
  both representations are written: under `accumulators` there is no second
  record to compare against, which is the whole reason the window in which this
  question is answerable is the dual-write window.
- **A single settlement may straddle the boundary, and is isolated when it does.**
  The interval that was open when the boundary arrived is opened and closed by
  that one settlement, exactly as a capped one is. It is counted once (its raw
  row is above the boundary and therefore excluded), and isolating it is what
  makes the invariant exact: a segment with `started_at < C <= settled_through`
  AND `settle_count > 1` is a defect, and nothing else is.
- **Apportionment is exact only to within one settlement per window edge.** Fine
  for a usage chart and for an admin P&L that already says "approx". Not fine for
  a spend limit, which is why every enforcement caller reads `usagePeriod`, whose
  answer is a SUM over an equality on `period_start` with no arithmetic at all.
- **A month-boundary segment carries up to one cycle of the previous period's
  wall-clock in its span.** The 'period' close is lazy — it happens at the first
  settlement of the new month, at `settled_through`. Charts therefore show up to
  60 seconds per sandbox in the old period that the invoice counts in the new
  one. This matches `billing_usage_period_org`, which keys on the settlement
  instant, so the two agree.
- **`sandbox.create` rows are still written in every mode**, including
  `disabled`. They are activity-driven, so they are not the scaling problem, but
  `billing_events` does not stop growing under `accumulators` — its growth merely
  stops being a function of time.
- **No historical backfill.** Raw history stays readable through the boundary
  split; nothing rewrites it into segments. Shape (`cpu`, `ram_mb`) is not on the
  raw rows, so a backfill could only approximate `billed_secs` and the segment
  shape, and its only payoff would be archiving raw rows sooner.
- **Long-lived snapshots defeat HOT pruning.** A long `pg_dump` or a REPEATABLE
  READ reporting session blocks in-page reclamation for its duration and shows as
  a dead-tuple ramp. It recovers; it is a scheduling concern, not a correctness
  one.
- **`billing_usage_segments` is not in `HOT_TABLES`.** It has no writer in the
  default mode and is empty everywhere, so its indexes ship in the transactional
  migrator. It must join that list in the change that enables segment writing in
  production, so later indexes are routed to the concurrent hand-applied lane.

## Adversarial review

Two independent red-team passes were run against the implementation before it was
proposed, one on the writer and one on the readers and rollout. They agreed on
several findings, which is the main reason to believe the rest.

**What survived attack**, stated because it is the load-bearing part: exactly-once
(no path writes or mutates a segment without winning the watermark
compare-and-swap, and none wins and skips it); the uniformity contract (no
sequence of start/stop/resize/price/outage/re-anchor/undelete/rollover/flag-flip
produced a non-uniform segment that passes the guard); dual-write parity (proven
equal across six flush scenarios, not argued); HOT eligibility; and literal
safety (`lit()` admits no quote, backslash or comment introducer and throws
rather than sanitising, and every value reaching it is a ULID, an ISO timestamp
or a closed set of reason literals).

**What did not survive, and is fixed here:**

- The cutover closed segments BEFORE fencing `open_ver`. `closeOpenSegments` is
  one statement, so under READ COMMITTED its snapshot cannot see a segment a
  concurrent settlement inserts afterwards; that segment survived the cutover and
  straddled the boundary permanently. Reproduced with two connections. Fixed by
  fencing first, closing second, and taking the boundary LAST with
  `clock_timestamp()` — a boundary read first is the transaction's start time and
  therefore EARLIER than the settlements the transaction then waits for, which
  reintroduces the same straddle by a different route.
- `resetConfig` went through neither refusal, so the ordinary "reset billing
  config to defaults" gesture could unset the boundary on a fleet that had already
  stopped writing raw rows: $0.00 reported to every customer while wallets kept
  being debited, and every spend limit reading zero. Same shape as an incident
  this repo already documents one key over.
- `write_mode='events'` was accepted while the boundary was set. Usage above the
  boundary is then recorded by neither representation and counted by neither.
  Measured at 49.8% of the true month-to-date figure, growing without bound.
- `usageSeries` had three independent off-by-ones (the bucket at exactly `to` was
  generated and given a full share; the first bucket was not clipped to `from`;
  the wholesale branch leaked past `to`) and bucketed in the SESSION timezone
  while the raw side buckets in UTC. On a `+05:30` session a full day of spend was
  reported against the previous calendar day. Measured errors up to +48.9%.
- A capped settlement stamped `close_reason = 'cap'` on the PREVIOUS, perfectly
  uniform segment, which the reader then refused to apportion — dropping hours of
  usage into a single chart bucket while totals stayed correct.
- The deploy-window gate read the boundary's VALUE, so a backdated boundary
  satisfied it instantly. It was fixed to read when the row was written, and has
  since been removed entirely in favour of the readiness conditions.
- The gate never required the boundary to have ARRIVED. The cutover stamps it
  120s ahead so in-flight settlements land on the old side; activating before it
  arrives stops the raw rows while the readers are still reading them, so
  everything settled in that window is counted by neither and the wallet is
  debited anyway. The 24h wait had been hiding this by accident.
- The fence's storage arm compared `NEW > OLD` on a NULLABLE column, so with OLD
  NULL the predicate was NULL and the trigger did not fire at all — an unstamped
  build advanced the arm from NULL and debited the GiB-hours with no evidence.
- The fence was created ENABLE ORIGIN, so `session_replication_role='replica'` —
  what a restore and a logical-replication apply worker run under — skipped it.
- Both `seg_writer_at` stamps used `now()`, which is transaction-constant, so a
  second settlement of one watermark in one transaction looked exactly like a
  build that cannot stamp and was refused.
- The migrated readers had gained a `ts < now()` upper bound from the APPLICATION
  clock while `ts` is stamped by the DATABASE clock. Two readers on the same org
  disagreed by 2x. The "up to now" readers now pass no upper bound at all, as
  they did before.
- `usagePeriod` was a `>=` on `period_start` where its own docstring promised an
  equality, so a closed month counted every later month too.
- The window predicate used `COALESCE(ended_at, settled_through)`, which is not
  sargable, so the `ended_at` indexes were never chosen and the cluster-wide
  admin and `/metrics` reads sequentially scanned the table. Split into two
  arms. `settled_through` itself can never be indexed — every settlement
  rewrites it.

Each fix was re-verified against the original reproduction.

**Still open, deliberately:** the hour-series query joins each segment against
every bucket it overlaps, so its cost grows with segment lifetime — which is the
property the table exists to have. At 500 month-long segments an hour series over
30 days measured ~1.5s against ~8ms for the equivalent window query. The default
dashboard call (hour buckets over 24h) is unaffected. A per-org hourly rollup
would remove it and is not built here.

### Review findings, and what they changed

A source/CI review after the adversarial passes found two transition defects that
the red teams had not:

- **A delayed stop flush could pull a segment across the boundary.** A stop
  captures its timestamp before the cutover and may settle after it. Its own
  segment sits below the boundary, which looks correct — but a stop closes
  compute and leaves STORAGE open, and the next sampler's storage base equals
  that segment's `settled_through` exactly, so continuity is intact and the span
  extends cleanly across. Its lower half was then counted as raw rows AND inside
  the segment: not a duplicate wallet debit, but wrong reported spend and wrong
  enforcement. The `created_at` verifier could not see it, because the segment is
  created AFTER the cutover. Fixed by making the boundary a hard cut in the
  planner, isolating a settlement that straddles it, and checking the SPAN rather
  than creation time. Both halves have a regression test that fails with the rule
  removed.
- **The cutover proved a writer, not the fleet.** Recent segments show the
  sampler-lease holder writes them; the stop and delete flushes run anywhere. An
  older process in `dual` writes raw rows above the boundary that no reader
  counts, and the `accumulators` age gate is too late to catch it — the damage
  starts at the reader cutover. Fixed with the `seg_writer_at` stamp above.

Two further hardenings came out of the same review: the flush now fences on
`open_ver` as the sampler does (the cutover bumps it without touching
`billed_through`, so a flush that read its anchors beforehand would otherwise
still win), and the boundary is set a short way in the FUTURE so every process
has refreshed its config before any settlement can reach it.

A follow-up review found the two above were still reachable:

- **Readiness evidence was overwritten and excluded** — the mutable-stamp problem
  described in the limitations. Replaced with the append-only coverage gate.
- **The boundary could be stale beyond any lead time.** `loadConfig` deliberately
  swallows a failed refresh and keeps the last-known map, so a process whose
  refresh is wedged holds a stale boundary *indefinitely* and the two-minute lead
  protects nothing. **Both writers now read the boundary from the database**, in
  the same snapshot as the settlement they are about to make: the sampler as a
  subquery on its candidate scan, the flush inside its own transaction. Staleness
  is unrepresentable rather than unlikely. Readers may keep the cache — a stale
  reader reports a consistent older split; a stale writer corrupts the record.

  A related fail-open went with it: an unparseable boundary was read as *no*
  boundary. It now throws, which defers the batch. That matters because
  `app_config.value` is jsonb and the extracted text is bare or quoted depending
  on which driver wrote it — drizzle binds the parameter as text, `postgres.js`
  JSON-encodes it a second time. Both encodings are accepted; neither is guessed
  at.

## Test evidence

All measurements on an isolated single-node rig, its own database, its own
ports, synthetic tenants only. No production data or credentials were used.

Fixture: 700 sandboxes across 25 orgs, 105 running and 595 stopped-with-disk,
plus three days of generated history (3,935,750 rows / 1293 MB).

Acceptance thresholds were fixed **before** the design was chosen.

| | threshold | measured |
|---|---|---|
| T1 inserts per cycle | >= 10x fewer | 910 -> 0 in steady state |
| T2 steady-state rows bounded | must not grow with cycles | 805 opened in cycle 1, **0 added over the next 24** |
| T3 readers | none >2x baseline p95; the two worst must improve | see below |
| T4 settlement p95 | <= 208 ms | 129.5 ms in `dual` (baseline `events`: 138.8 ms) |
| T6 updates stay HOT | >= 95% | **99.8%** (17,672 of 17,710) |

T3 needs its own measurement, because the obvious one is worthless: the rig's
segments cover about an hour while its raw rows cover days, so timing "with the
boundary set" would compare a multi-day raw scan against an hour of segments and
flatter the new code for the wrong reason.

Instead a synthetic compact history was built covering the SAME 30-day window as
the raw rows, for the same fleet, and the two representations were timed head to
head on identical questions — 3,888,000 raw rows against 2,400 segments, a ratio
of 1620:1.

| 30-day question | raw rows | segments |
|---|---|---|
| org rollup by size class | p50 2,784 ms / p95 10,612 ms | **p50 1.0 ms / p95 2.2 ms** |
| by-sandbox, top 200 | p50 1,119 ms / p95 1,640 ms | **p50 2.3 ms / p95 2.8 ms** |

The raw side of that fixture is sampled at one row per ten minutes rather than
per minute, so it UNDERSTATES a real fleet's raw cost by about 10x. The
comparison is therefore conservative in the compact side's favour, and the real
gap is larger.

With the boundary UNSET — the state every deploy of this change is in — the
readers are byte-identical to what they were, verified by reconstructing the old
fragment and diffing totals: identical to the micro-dollar. So T3 has no
regression risk on deploy day; the numbers above are what the cutover buys.

Parity over a 10-cycle dual window was exact to the micro-dollar across
cpu-seconds, GiB-seconds of RAM, GiB-seconds of storage and money, and matched
the period accumulators as well.

Live invariants over the resulting segments: no misaligned closes, no segment
billing more than it spans, no `(sandbox, resource)` pair with two open rows, and
**zero non-uniform segments**.

Unit coverage of the planner is exhaustive against a table of discontinuities,
including the 899/900/901 cap edge, close-reason precedence, and a deterministic
200-settlement property fold checking that totals are conserved, that at most one
segment per resource is ever open, that versions never collide and that the
uniformity bound holds throughout.

### The cutover, end to end

Exercised on the rig rather than reasoned about, in `dual` with a fresh writer:

- pre-flight blockers: none, and the dry run correctly refuses when the newest
  segment settlement is stale (measured: it reported the sampler lease holder was
  not writing segments after a 401-second gap);
- the move closed 805 open segments and fenced 705 watermarks in one transaction;
- `verifyCutover().straddling = 0`, and still 0 after a further settlement;
- every segment above the boundary was created above it;
- and the money is unchanged across the flip: **23,302,385.8 micro-dollars before
  and after**, drift 0. The same settlements are counted once by the raw rows
  below the boundary and once by the segments above it.

### Real-time soak

Not a time-shifted fixture: a control plane settling a 700-sandbox fleet in
`dual` against its own database, in real time, for **18 minutes 58 seconds and 20
settlement cycles** (2026-09-09 06:11:50Z to 06:30:48Z). Statistics counters were
reset at the start; the fillfactor migration was applied before it began.

| table | heap | updates | HOT | dead |
|---|---|---|---|---|
| `billing_events` | 47.74 -> **50.51 MB** | - | - | 0 |
| `billing_usage_segments` | 2.26 -> **2.26 MB** | 15,295 | **100%** | 805 |
| `sandbox_billing_watermark` | 0.51 -> **0.51 MB** | 13,300 | **100%** | 716 |
| `billing_usage_period_org` | 0.02 -> **0.02 MB** | 9,231 | 99.9% | 102 |

That is the whole thesis in one table: the per-minute rows grow, the compact
tables do not, and every update on them stays on its page. Open segments held at
805 for the entire run, which is exactly `running x 2 + stopped-with-disk`, and
no interval hit the cap.

Settlement cost p50 179 ms, p95 240 ms, p99 240 ms across the 20 cycles, with
`lost=0` on every one and zero deferrals or batch errors. Connections stayed at 8
of 100.

The watermark's 100% is the number worth noting: it read 8.4% before its
fillfactor was set, on the same fleet.

### What the numbers do NOT show

The growth harness ages the fixture backwards to simulate elapsed time, which
rewrites indexed columns on every segment row. Index growth measured during
those runs is the harness's own and is not attributable to the writer; only the
HOT ratio, which is sampled around the sampler call alone, is.
