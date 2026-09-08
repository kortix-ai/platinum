# Billing accounting — internal engineering notes

**Internal. Not published.** This file is in `apps/web/docs-site-exclude.txt`, so
`sync:docs` never copies it into `content/docs/`. That keeps it out of the docs
site, its search index, `/llms*.txt` and the Ask-AI corpus. A test
(`apps/web/test/billing-accounting-docs.test.js`) runs the real sync and fails if
it ever appears. Companion to `billing-request-meter-internal.md`, which owns the
in-memory request meter and the accepted loss in #933.

This document states what the accounting guarantees, what it does not, and what
is still owed. It is written to be falsifiable: every claim below names the test
or the measurement behind it.

---

## 1. The accounting contract

**Metering** and **charging** are different things and are scoped differently.

| | Written by | Fenced by | Scope |
|---|---|---|---|
| Compute/storage interval | `sampleUptime`, the stop flush, the terminal flush | compare-and-swap on `sandbox_billing_watermark` | every live sandbox |
| Request | `settleRequestBucket` | cumulative claim on `billing_request_watermarks` | cell runtimes with a price set |
| Debit | the same transaction as the metering above | `credit_ledger.idempotency_key` | `flags.billing_enforced` ∧ allowlist ∧ not internal |

Three invariants, and the tests that hold them:

1. **Every second is billed exactly once.** The watermark CAS is the fence.
   `billingFinalize.int.test.ts`, `billing.sampler.int.test.ts`.
2. **Metered and charged are the same event.** The debit commits in the
   transaction that moved the watermark; a failed debit rolls the interval back
   and it is re-billed next cycle. `billingSettlement.int.test.ts`.
3. **A replay collapses.** Every money write carries a business idempotency key.
   `billingLedgerGuards.int.test.ts` — including the case where the key exists
   and enforces nothing.

### What "disabled" means, exactly

`billing.write_mode = 'disabled'` stops **new capture**. It does not retroactively
cancel work already captured: request receipts taken before the flip settle under
the policy frozen at capture — their price, their sinks, their enforcement scope.
This is deliberate (#934) and `requestMeter.mode.int.test.ts` pins it. Do not
read "disabled" as "nothing will be charged"; read it as "nothing new will be
metered".

Re-enabling re-anchors every live watermark to the moment of enablement, so a
disabled period is never retro-billed. **Both** writers do this — `setConfig` and
`resetConfig` — since reverting the key to its shipped default of `'events'` is
also a resumption. `billingControls.int.test.ts`.

### Never metering on an unread configuration

`loadConfig` never throws. A first-load failure leaves the cache empty and every
`cfg*` read returns the shipped default — `'events'` for an operator running
`'disabled'`, our rates for their prices, and those rates are frozen into rows
and receipts for good. `configLoaded()` distinguishes "never loaded" from
"loaded, and the operator set nothing"; the sampler idles and the request meter
admits nothing until the first successful load. An empty `app_config` is a
successful load, so a fresh install is unaffected.

---

## 2. Source of truth for reported usage

`usageSource.usageEvents` is the **only** fragment that answers "what did this
cost". It is the raw `billing_events` rows unioned with the request receipts
captured while the raw-row sink was off — never both representations of the same
usage. Every reader goes through it: the customer usage endpoints, the usage
series, per-sandbox usage, org spend limits, per-member caps, the admin finance
panel, `/metrics`.

`usageReaderConsistency.int.test.ts` enforces this structurally: no module under
`apps/api/src` may match `FROM billing_events` outside a named allowlist
(`usageSource.ts`; `orphanBackups.ts`, which asks who owned a sandbox rather than
what it cost; the test factories). Writers are unaffected — they use the drizzle
table.

### `billing.write_mode = 'accumulators'` is refused, and why

The mode meters correctly and reports nothing. Measured on a seeded sandbox:
identical metering, 8400 µ$ accrued in both `'events'` and `'accumulators'`, and
in the latter `getOrgUsage`, `getSandboxUsage` and the usage series all return 0
while the wallet is still debited. Org spend limits and per-member caps read the
same aggregates, so no limit can trigger either.

`billing_usage_segments` — the table the compact reader would be built on — has a
schema, **no writer and no reader**. Until it has both, the cutover is not
completable, and a partial reader that is right only at month boundaries would be
worse than none: two readers disagreeing about one org's spend is the failure
`usageSource.ts` exists to prevent.

So `setConfig` refuses the value and names what goes dark. A **stored** value is
still honoured rather than coerced — rejecting it in the validator would make
`loadConfig` ignore an existing row and flip a live fleet into `'events'` at the
next refresh with every watermark unmoved. `billingSinks()` logs it instead,
rate-limited. `'dual'` is the migration path.

**Owed:** a writer for `billing_usage_segments`, then readers for the four usage
shapes (arbitrary window, per size class, per sandbox, time series) and the two
spend aggregates. Only then is `'accumulators'` selectable.

---

## 3. The replay guard

`applyCreditAdjustment` claims its ledger row with a **targetless**
`ON CONFLICT DO NOTHING`, so it dedups against every unique key on the row. The
guard used to ask `pg_indexes` whether `credit_ledger_idempotency_key_key` was
listed. That view cannot distinguish an index that enforces uniqueness from one
that does not.

Measured on PostgreSQL:

| index state | listed in `pg_indexes` | dedups | `CREATE ... IF NOT EXISTS` repairs it |
|---|---|---|---|
| healthy | yes | yes | n/a |
| `indisvalid=false, indisready=true` | yes | **yes** | no — but uniqueness holds |
| `indisready=false` | yes | **NO** | **no — it is skipped** |
| absent | no | no | yes |

Row 3 is the hole: one idempotency key, three claimed rows, three debits, nothing
logged. Worse, once the duplicates exist the rebuild is **refused** — the damage
blocks its own repair, which is why the guard fails closed rather than warning.

**WHICH PATHS ARE ACTUALLY EXPOSED — corrected by live testing, 2026-09-08.**
An earlier draft of this document and of the guard's own text claimed a
redelivered Stripe event would grant twice without this key. That is **wrong**,
and the live rig disproved it. `credit_ledger` carries two unique keys and the
claim INSERT is targetless, so it dedups against *either*:

| path | idempotency_key | stripe_event_id | exposed by this key alone |
|---|---|---|---|
| checkout / async purchase grant | yes | yes | **no** — the other key catches it |
| trial grant | yes | yes (`trial:<org>`) | **no** |
| sampler usage debit | yes | no | **YES** |
| request settlement debit | yes | no | **YES** |
| admin adjustment, promo redemption | yes | no | **YES** |

Measured on a live control plane with the key set to `indisready = false`: a real
paid `checkout.session.completed` replayed with the webhook gate removed reported
`applied=false` and left the balance untouched — the `stripe_event_id` key held.
Three usage debits of one interval under one key debited **three times**, balance
$10.00 → $9.00 → $8.00 → $7.00, three ledger rows. With the key repaired, the
same three calls produced one row and one debit.

So the dangerous paths are the automated, high-frequency ones, which have no
second key. The 503 gate on the Stripe webhook is belt-and-braces for the case
where both keys are absent; it is not the primary protection for purchases, and
this document no longer claims it is.

**REPAIRING IT, for real.** `credit_ledger_idempotency_key_key` is owned by a
CONSTRAINT, so `DROP INDEX` is refused and the rebuild then fails with "relation
already exists" — this happened on the first repair attempt here. The sequence is:

```sql
ALTER TABLE credit_ledger DROP CONSTRAINT credit_ledger_idempotency_key_key;
CREATE UNIQUE INDEX CONCURRENTLY credit_ledger_idempotency_key_key ON credit_ledger (idempotency_key);
ALTER TABLE credit_ledger ADD CONSTRAINT credit_ledger_idempotency_key_key UNIQUE USING INDEX credit_ledger_idempotency_key_key;
```

Duplicates admitted while the key was down must be reconciled **before** the
rebuild, or it fails on them.

`billingLedgerGuards.ts` reads `pg_index` directly and covers every uniqueness key
a money write claims through, classified by failure mode:

- **silent** — a targetless `ON CONFLICT`. Absent, the money simply moves twice.
  These gate. `credit_ledger` ×2, `topup_attempts` ×2,
  `billing_refund_requests_idem_key`.
- **loud** — an explicit conflict target. Absent, Postgres raises 42P10 and the
  transaction rolls back, so the work retries. Reported, never gating.

The Stripe webhook refuses money events with 503 while a silent key is not
enforcing; redelivery defers the grant instead of applying it twice. Scoped to
events that write a ledger row, and after signature verification so it cannot be
used to probe schema state. `platinum_billing_ledger_guard` exposes it — verified
going 1 → 0 on a live control plane when the index stopped enforcing.

### The two-lane migration hazard

`credit_ledger_idempotency_key_key` and `credit_ledger_ext_ref_idx` are built by
the **hand-applied** lane (`apps/api/migrations/`, `CONCURRENTLY`, outside a
transaction) because a plain `CREATE INDEX` on that hot table blocks writers for
the whole build. `bun run db:migrate` does not run that lane. A database
provisioned with `db:migrate` alone therefore has **no replay protection at all**
— reproduced on a fresh database: three ledger rows and a 3× debit for one key.

CI applies both lanes (`tests.yml`, `db-migrations.yml`), so the suite is not
affected. Any hand-provisioned environment is. The boot check plus the gauge is
the detection; applying the hand lane is the fix.

---

## 4. Enforcement

Both spend gates cache a verdict per org / per (org, member). Each entry now
carries **which period it answers for** and **when it was computed**. A read from
a different period, or older than ten refresh cycles (`GATE_MAX_AGE_MS`), falls
open — the contract this cache already documents for a missing key — and is
counted (`platinum_spend_gate_failopen_total`).

Before that, a bare boolean computed on the 31st kept 402-ing on the 1st, and
because `evaluateSpendLimits` swallows its per-org errors, a failing evaluator
left the block in place indefinitely with nothing logged.

**Deliberate fail-open posture, unchanged:** the credit gate, the internal-org
lookup and the tombstone/balance lookup all fail open on a DB error. A transient
blip must not become a platform-wide 402. Worst case is a short window of free
spend.

**Overshoot is real and is not bounded here.** The gate is refreshed once a
minute and the sampler debits once a minute, so an org can exceed a limit by up
to roughly one cycle of its own burn, plus whatever a single request costs.
`platinum_billing_oldest_unsettled_compute_s` is the measurement; there is no
mechanism that caps it, and none is claimed.

---

## 5. Reconciliation

`billingReconcile.ts`, read-only by construction. A repair is a human,
auditable `admin_adjustment` with a reason — never a balance overwrite. A
reconciler that could fix its own findings would erase the evidence.

1. **Wallet = Σ(signed ledger).** `unbacked` (a balance with no rows — an account
   predating the ledger, or one whose rows were removed) is classified apart from
   `mismatch` (rows exist and do not sum). Conflating them buries the second.
2. **Accrual vs debits**, per (org, period). `accrued > debited` is **not** a
   finding: enforcement is scoped, so it is the normal state for most of the
   fleet. Reported: money taken that was never metered, and a period counter
   disagreeing with the ledger row written beside it. Per-settlement rounding is
   allowed for out of `settle_count`.
3. **Provider vs grants.** A pure comparator; charges are keyed by PaymentIntent
   because that is what `external_ref` stores. A charge with no PaymentIntent is
   skipped and counted rather than keyed by something no row can match — an
   invented finding is worse than a missed one. Rows with a NULL `external_ref`
   (historical grants a backfill could not attribute) are counted, not reported.

`GET /internal/admin/billing/reconcile` returns all three and states what it does
not cover. The provider half is opt-in and bounded to one page per object type.

---

## 6. Retention

Nothing reaped any billing table before this. `billing_events` grows with time
rather than activity and was 999 MB / 72% of the production database when last
measured.

`scripts/billing-archive.ts`, disabled by default:

- **No default cutoff, ever.** An archived row is a row some reporting window can
  no longer see, so retention is a product decision. Every entry point refuses
  without an explicit `--older-than-days`.
- **Three classes.** Usage evidence is deletable. `credit_ledger` and the payment
  records never are — a balance is a materialised sum of them. Request receipts
  sit behind a **7-day replay fence**: a receipt is what stops a retried
  settlement charging twice, and a pending batch lives in process memory and
  cannot be enumerated, so the fence is a floor (buffer sweep 1 h, drain 5 s,
  retry backoff ≤ 1 min), not a measurement. Receipts written with the raw-row
  sink off are also the only record of that usage.
- **Order is the safety.** Keyset-select → write → read back and verify against
  the file's own hash and accounting totals → delete **by the ids in the file**,
  never by re-running the predicate.
- **Bounded.** Per-batch `statement_timeout` 30 s / `lock_timeout` 2 s,
  `--max-rows`, `--max-ms`, and a resume cursor. Parity is checked over the run's
  own range, since a concurrent sampler is writing throughout.
- **Three switches to delete:** `--delete`, `--yes`, and
  `PT_BILLING_ARCHIVE_ALLOW_DELETE=1` in the process environment. Deliberately
  not a database config key: a destructive default that lives in the database can
  be turned on from a web form.

Proven end to end on an isolated database: 8 rows / 4800 µ$ inventoried,
archived, deleted, verified on disk, restored exactly, restore idempotent.

### The stale constraint

`billing.ts` still carries a comment calling it a HARD CONSTRAINT that a
retention purge preserve each live sandbox's latest uptime/create row. That was
true when `MAX(billing_events.ts)` was the anchor. It is not: the anchor is
`sandbox_billing_watermark`, claimed by compare-and-swap, and no path reads
`MAX(ts)` over `billing_events` (verified before the archiver was written). The
real constraint is **reporting**.

### Reclaiming disk is a second step

`DELETE` marks rows dead and returns nothing to the OS.

- `VACUUM` / autovacuum — space becomes reusable **by that table**. No lock.
  Usually enough if the table keeps growing.
- `VACUUM FULL` — returns space to the filesystem, `ACCESS EXCLUSIVE` for the
  whole rewrite. On a multi-hundred-GB table that is an outage.
- `pg_repack` — same rewrite without the long lock, needs free space ≈ the table
  size. The only realistic option on a live system.

Plan for the disk needed **during** the reclaim. Indexes dominate the relation
size the inventory reports and are rebuilt by all of the above.

---

## 7. What is NOT guaranteed

Stated plainly, because a clean test run is not a proof of any of these.

1. **In-memory request counts are lost on abrupt termination** (#933). SIGKILL,
   OOM, or host failure loses active counters and pending retry batches. Pending
   retries can push the window past one sampling interval. Not fixed here.
   `platinum_request_meter_backlog` is the size of the window.
2. **`accumulators` mode has no reader.** Section 2. Refused, not fixed.
3. **Enforcement overshoot is unbounded.** Section 4.
4. **Archival is lossy for reporting by design.** There is no rollup behind it;
   an archived window is genuinely no longer queryable until restored.
5. **The provider reconciliation reads one page per object type.** A longer
   window truncates, and it is reported rather than paged.
6. **Ledger rows with no `external_ref` cannot be reconciled** against the
   provider at all.
7. **`unbacked` wallets are indistinguishable** from wallets whose rows were
   deleted. The classification is a hint, not a diagnosis.
8. **No production load measurement.** Everything above was measured on a laptop
   against an isolated PostgreSQL with single-digit row counts. Laptop numbers
   are not capacity proof. Section 8 is what is owed.

---

## 7a. What was proven on real hardware

A microVM on a live Linux host (Cloud Hypervisor on KVM), driven by an isolated
control plane against its own database. Template built ON the host from
`python:3.12-slim` via podman; the guest answered `exec` over the vsock RPC and
returned the marker file the build step wrote, so the thing being metered was a
real guest, not a row.

**Uptime metering, four cycles.** Each 60s cycle billed exactly 60 cpu-seconds
and 30 GiB-seconds (`round(60 * 512 / 1024)`). Over the run, wall-clock 193s
against billed 193s — no drift in either direction.

**Stop flush.** Watermark 18:26:03.425, stop at 18:26:36.54, residual 33s; the
flush row billed cpu 33 and ram_gib 17 (`round(33 * 512 / 1024)`). Across the
whole first life, 287s wall against 286s billed: exactly one second lost to the
`floor` at the first partial sample. Customer-favourable and documented, not a
defect.

**Resume.** Stopped 18:26:36, restarted 18:27:07, first sample 18:28:03 billed
55s — measured from `started_at`, not 87s from the stop. The stopped gap is not
billed for compute.

**Enforcement.** With the flag on, the debit matched the rows to the micro-dollar
on every cycle: 55x10 + 28x4 = 662 debited 662; 60x10 + 30x4 = 720 debited 720.

**Terminal flush.** Delete at 18:29:41, watermark finalized 18:29:40.83, flush row
cpu 37 and ram_gib 19, debit 446 = 37x10 + 19x4. Exactly one flush ledger row, and
the Cloud Hypervisor process was gone from the host.

**Whole-run invariants.** 438 cpu-seconds and 221 GiB-seconds over 18 uptime rows
across two sandboxes. Metered-while-enforced 7198 micro-dollars, debited 7198 —
exact equality. Zero duplicate (ts, size_class) rows, so no interval settled
twice. Zero accrual findings from the reconciler. The 9436 micro-dollars metered
BEFORE enforcement was switched on stayed correctly un-debited, and the
reconciler did not report it — which is the deliberate exemption, working.

**Request metering, the negative half.** Five requests that reached the preview
gateway but could not reach the guest returned 502 and moved the meter by ZERO.
A failed guest connection is not billed. The positive half could not be driven on
this rig: the edge proxy is not running on that host, and standing one up would
have meant exposing the control plane's database to it. It stays covered by the
local chain tests that run a real edge and a real guest server in-process.

## 8. Owed before this is production-ready

- Representative-load measurement: settlement latency, connection pressure, row
  growth and backlog drain under production-shaped traffic, plus a sustained
  database outage and its recovery.
- A real-host run of the CP → edge → guest request chain, counting guest
  responses against receipts.
- Stripe **test-mode** end-to-end with an isolated webhook receiver: duplicate,
  reordered, delayed and replayed deliveries; a payment that succeeds with the
  grant failing; an unknown network outcome; concurrent top-ups.
- A staged rollout for the archival tool: inventory on a production replica
  first, then a bounded archive-only run, and only then a delete with the
  reclaim step planned.
- The `billing_usage_segments` writer and readers (section 2).
