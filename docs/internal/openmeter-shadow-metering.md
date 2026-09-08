# Shadow usage export to OpenMeter (Phase 1)

Engineering behaviour, verified facts, and limits for the observe-only usage
export. Excluded from the documentation site, search, and LLM corpus.

Phase 1 proves that committed Platinum usage can reach an external aggregator
asynchronously, survive delivery failure, and produce matching totals. It does
not make that aggregator authoritative for anything.

## What stays authoritative

Platinum owns billable lifecycle intervals, request classification, prices,
exemptions, wallet balances, the credit ledger, enforcement, and every Stripe
interaction. The aggregator receives physical quantities and nothing else. No
code path in this integration reads or writes a price, a balance, a ledger row,
or an enforcement decision, and no customer-facing total changes.

If the whole integration were deleted, native billing would produce identical
money.

## Pinned versions

| Component | Pin |
| --- | --- |
| OpenMeter | `ghcr.io/openmeterio/openmeter:v1.0.0-beta.232` (digest pinned) |
| Kafka | `confluentinc/cp-kafka:8.0.3` |
| ClickHouse | `clickhouse/clickhouse-server:25.12.3-alpine` |
| Postgres | `postgres:14.20-alpine3.23` |
| Redis | `redis:7.4.7` |

Every OpenMeter release ever cut is a `v1.0.0-beta.N`; there is no GA and never
has been. `beta.232` is the newest of that de-facto production channel, not a
stable release, and there is no semver contract between betas. Diff
`api/openapi.yaml` before moving. The project's own quickstart tracks a mutable
`latest`, which we do not: an unpinned aggregator makes a replay or recovery
result unreproducible.

Metering needs the server, the sink worker, Kafka, ClickHouse, Postgres (meter
definitions live there, not in ClickHouse), and Redis. The balance worker,
billing worker, notification service, jobs runner and Svix are the commercial
billing surface and are absent, with `credits.enabled: false`. Verified: the
remaining six come up healthy and serve ingest and query.

Redis is optional upstream and mandatory here. The default dedup store is
in-process memory that a restart erases, and the ClickHouse events table is a
plain `MergeTree` with no TTL and no storage-level dedup, so the Redis
expiration is the only thing between a replayed event and a doubled aggregate.

## Shape

Capture writes one row inside the native settlement transaction. A separate
worker delivers it. A reconciler compares totals. Nothing on the request,
lifecycle, or enforcement path ever calls the aggregator.

```
settleRequestBucket tx ──► billing_usage_outbox ──► exporter ──► OpenMeter
        │                          │                                │
   native billing            (or) export_gaps                  meter query
        └──────────────── reconciler compares all three ────────────┘
```

### Capture

The hook is the last statement of `settleRequestBucket`, immediately after the
cumulative claim advances. That position is not cosmetic. Everything before it
is what makes an unknown `COMMIT` outcome safe to retry, and it also means the
existing replay guard returns before the hook on a confirmed replay, so one
settled interval yields exactly one export row without a dedup table of its own.

The transaction grows by at most one statement, and by none when capture is off.

There is no `try`/`catch` and no `SAVEPOINT` around the insert. A failed
statement poisons a Postgres transaction; catching it in JS and continuing only
fails at `COMMIT` with a worse error, and a savepoint would double the statement
count inside a 2 s budget to survive a case only a bug or a full disk produces.

### Quantities are deltas

The native receipt is cumulative. The exported quantity is the advance,
`to - from`, enforced by a table constraint. Re-exporting a growing running
total would inflate a `SUM` meter on every send.

### Delivery

Claims use `FOR UPDATE SKIP LOCKED` with a lease, round-robin across
organizations. Leases outlast the HTTP call and acknowledgements are conditional
on still holding one, so a slow acceptance arriving after takeover cannot mark
rows another worker is mid-flight on. Blue-green rollout runs two control planes
briefly; single-writer is never assumed.

Only a definitive per-row rejection advances a row toward quarantine. Timeouts,
resets, black holes and 5xx are unknown outcomes: the aggregator may already
hold the bytes. Counting those against a row would quarantine an entire backlog
for something no row did wrong, so an outage is bounded by the backlog ceiling
instead of by an attempt counter.

## Verified behaviour of the pinned release

Measured against the running stack, not read from documentation.

| Behaviour | Result |
| --- | --- |
| Ingest success | `204`, no body, **no per-event results** |
| Dedup identity | `id` + `source`. Same id, different source ingests twice |
| One malformed event in a batch | Whole batch `400`, **nothing in it stored** |
| Unparseable `data` value | Accepted `204`, then **silently dropped** at aggregation |
| Explicit `null` under a grouped path | Rejected `400` |
| Query `from`/`to` | Documented inclusive; **measured half-open** on the upper bound |
| Late event (`time` 20+ days old) | Accepted, lands in its own hour |
| Future event (`time` +2 h) | Accepted |
| Batch size | 20 000 events / ~6 MB accepted in one request |
| Ingest → query visibility | ~200 ms for a single event |
| `GET /api/v1/events` lookback | **~32 days**; older windows rejected outright |
| Meter aggregate retention | Indefinite (no TTL) |

Four of these changed the implementation:

* **A 204 is not evidence.** A value the aggregator cannot parse is accepted and
  then dropped, so it never reaches a total and nothing but reconciliation
  notices. This is the reason the reconciler exists.
* **An absent user must be an absent key, not a null.** Internal traffic
  legitimately has no user; sending `null` would have made every unattributed
  request a poison event.
* **A batch rejection is not itemised, and one bad event takes the batch with
  it.** So a rejected batch is resent one event at a time. Without that, a
  single poison row blocks every healthy tenant that shared its batch.
* **`source` must be a function of the deployment lane alone** — never a host,
  pod or pid — or a retry after a rollout lands as a second aggregate.

The documented-inclusive / measured-half-open discrepancy on `to` is why the
reconciler ignores the response bounds entirely and filters every window by its
own `windowStart` against a half-open period. That is correct under either
behaviour and stays correct if a future beta changes its mind.

## Measured cost

Measured on one 8 vCPU / 15 GiB evaluation host running the six-service stack.
These are single-host evaluation numbers, not a capacity model, and not a
production sizing.

| Phase | Stack CPU | Stack RSS | Notes |
| --- | --- | --- | --- |
| Idle | ~10 % of one core | ~980 MiB | ClickHouse and Kafka dominate both |
| Normal (17 events/s) | ~17 % of one core | ~1 070 MiB | ingest p50 310 ms, p95 396 ms |
| Burst (50 000 events) | Kafka peaks ~1.6 cores | ~1 280 MiB | ingest 17 s, drained in 39 s |

* **Visibility lag**: ~0.2 s for a single event, ~0.4 s under steady 17 events/s.
* **Sustained sink throughput**: ~1 300–1 900 events/s after commit batching.
* **Disk**: 4.7 GB of images plus ~1.5 GB of volumes; ~76 000 events moved the
  root filesystem by ~0.1 GB. Retention, not ingest rate, will dominate growth,
  and there is no built-in TTL.
* **Native settlement overhead**: +0.11 ms p50, +0.06 ms p95 per settlement with
  capture on (0.55 → 0.66 ms p50), against a 3 s transaction deadline. One
  extra INSERT on a connection that is already open.
* **Native Postgres**: no new connection and no new pool. Capture reuses the
  settlement transaction; the exporter and sampler use the ordinary pool.

Sink throughput is a configuration cliff, not a capacity limit. The upstream
quickstart ships `minCommitCount: 1`, committing a Kafka offset per event; on
this rig that caps the sink near **1 event/second** with the worker at ~1 % CPU,
so a 26 000-event burst needed hours to become queryable. Batching commits
raised it by roughly three orders of magnitude. The trade-off is the crash
window: a sink crash can reprocess up to `minCommitCount` events, which is safe
only because dedup is on.

Volume assumption: Platinum meters aggregate streams, not guest requests. One
stream is one (sandbox, org, user, UTC hour, price, policy) and settles about
once a minute, so the exported event rate tracks **active streams per minute**,
not request rate. A fleet of 1 000 concurrent sandboxes produces on the order of
1 000 events/minute (~17/s) whether those sandboxes serve 100 or 100 000
requests/second. Any capacity claim must say which of those two numbers it
means. The measured burst rate is roughly two orders of magnitude above that
steady figure, so headroom is not the near-term constraint; retention is.

The evaluation host is not an approved deployment target and nothing here
establishes production capacity.

## Storage budget and the honest trade-off

The outbox insert shares the native settlement transaction. A table that could
not accept a row would fail the billing write with it. Shadow metering therefore
cannot promise all three of zero loss, unlimited outage tolerance, and zero
impact on billing.

The chosen policy: at `limits.usage_export_max_backlog` undelivered rows,
**capture sheds**. Native settlement continues untouched and the skipped
quantity is summed into `billing_usage_export_gaps`, keyed by organization,
meter and hour, so the record is bounded by (orgs × hours) rather than growing
like the thing being shed. A period with any shed quantity reports as `gap` and
can never report as `match`, however well the numbers line up.

Because the shed quantity is summed rather than discarded, a gap row is also a
coarse replayable source for a later backfill.

The ceiling is evaluated from a cached estimate refreshed off the settlement
path, never counted inside the transaction, which runs on one connection under a
2 s statement timeout and a 3 s deadline. A stale estimate fails toward capture.

**Operator actions before exhaustion**, in order: confirm the aggregator is
reachable and delivery is enabled; check `oldest pending age` rather than depth
alone, since a flat depth with rising age means delivery is stuck, not idle;
raise the ceiling only if disk allows; if the aggregator will be down longer than
the backlog allows, accept shedding and expect `gap` periods for that window.
Do not delete pending or quarantined rows to reclaim space.

## Running the tests

The integration suite needs a database with **both** migration lanes applied,
not just `bun run db:migrate`. The hand-written lane in `apps/api/migrations/`
builds `credit_ledger`'s unique idempotency key concurrently, and without it a
replayed debit silently succeeds instead of collapsing. Several suites depend on
that key without asserting it, so on a drizzle-only database they pass while
proving nothing.

This matters here specifically: the outbox insert shares the transaction whose
replay safety that key underwrites. The outbox's own uniqueness is its primary
key in `0072`, in the drizzle lane, so it does not inherit that gap -- and it
must stay there rather than moving to the hand-written lane.

Real-stack files (`e2e.int.test.ts`, `outage.e2e.int.test.ts`) skip unless
`PT_USAGE_EXPORT_URL` is set, and the outage file also needs `PT_OM_RIG_SSH`
because it stops and starts real containers.

## Limits

* **Not exactly-once.** Delivery is at-least-once; ingest is idempotent on
  (`id`, `source`) *within the aggregator's dedup window*. That combination is
  effectively-once only for a retry that lands inside the window of its first
  accepted ingest. A row whose first send has aged out is held back as
  `dedup_window_exceeded` rather than resent, because past the window a resend
  is a silent double count. Redis loss collapses the window to zero.
* **Per-event lookup expires before aggregates do.** `GET /api/v1/events` only
  covers ~32 days, so the "did this specific id arrive?" recovery path is
  unavailable for anything older, even though its quantity is still in the
  meter total.
* **Does not fix pre-commit loss.** Request counts held in memory are lost on an
  abrupt process exit before Postgres commits. Shadow capture is downstream of
  that commit and cannot observe what never committed. Tracked as #933.
* **Parity has a 7-day clock on one leg.** The native archiver removes
  `billing_events` and `billing_request_watermarks` past its replay fence, so
  native-versus-captured must be checked inside that window. Captured-versus-
  remote has no such limit.
* **A period is never final.** Failed batches are retained while the process
  lives, so an hour can settle much later. Report parity as of a time, with the
  undelivered count; do not stamp periods closed.
* **Stream ids are per-process.** A control-plane restart mints a new stream for
  the same sandbox-hour, so one hour legitimately produces several events. This
  is correct for a `SUM` meter and tests must not assert one event per hour.
* **Beta dependency.** See the pinning section.

## Enablement

`flags.usage_export_capture_enabled` and `flags.usage_export_delivery_enabled`
are separate and both default off.

Capture off is genuinely inert: no outbox write, no added statement, no polling,
no network call. Delivery off keeps capturing and stops all network activity,
which is how an aggregator is paused without losing usage — bounded by the
backlog ceiling.

First enablement covers new committed usage only. Earlier usage requires an
explicit backfill, which Phase 1 does not implement.

`PT_USAGE_EXPORT_URL`, `PT_USAGE_EXPORT_TOKEN` and
`PT_USAGE_EXPORT_DEDUP_WINDOW_HOURS` are boot-time environment values. The
endpoint is not a runtime flag because repointing a fleet mid-period would split
one period across two destinations. The token is never a config row: config rows
are readable from the admin surface.

The deployed dedup window and `PT_USAGE_EXPORT_DEDUP_WINDOW_HOURS` must agree.
The constant is a correctness bound, not a tuning knob: it decides when a resend
stops being idempotent.

## Not built

Wired: request usage only. The contract names `cpu_seconds`, `ram_gib_seconds`
and `storage_gib_hours` so it can extend without a schema change, and no
producer emits them. A resource gets an exporter when it has a stable cumulative
native claim to anchor `id = <meter>:<ref>:<from>:<to>` and its delta; until
then there is nothing honest to export, and none of its lifecycle accounting is
this integration's to redo.

Also not built: backfill of pre-enablement usage, an automated requeue for
quarantined rows, delivered-row retention enforcement, and any customer-facing
read of aggregator data.
