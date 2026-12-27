# Billing-feed 503: pool triage and replay validation

KRTX-6155 investigates `GET /v1/billing/events?event_type=sandbox.residential_proxy`.
This is an observation procedure, not authorization to change Production.

## What the incident establishes

The prior investigation recorded one distinct Production exception at
2026-12-26 19:02:48.038 UTC (two returned copies), in Better Stack application
2597178: `the database pool answered nothing for 5000 ms; retry`, SQLSTATE
`53300`, with `db/acquireDeadline.ts` in its stack. This establishes a pool
stall refusal, not its underlying database, proxy or replication cause.
Adjacent exec/expose 503s do not establish a shared cause.

The API route in `apps/api/src/api/billing.ts` delegates to
`apps/api/src/billingEvents.ts:listBillingEvents`. Authentication also uses the
database: this exception alone does not prove that the feed SELECT started.
`apiOnError.ts` maps database-unavailable errors to 503 with `Retry-After`;
do not mask the refusal, advance a consumer cursor or return an empty success.

## Missing observation: affected control-plane process

An authorized operator should correlate 19:02:43–19:02:50 UTC on the affected
process, or capture these together during the next occurrence. Historical
measurements that were not retained cannot be reconstructed from current gauges.

- Capture the applied `platinum_db_stall_overflow_enabled` and
  `platinum_db_stall_overflow_max` gauges, counter deltas for
  `platinum_db_acquire_statements_total` (request/overflow pools and outcomes),
  `platinum_db_stall_probes_total`, and `platinum_db_stall_overflow_no_room_total`.
  Keep each process separate; a restart resets counters.
- Capture pooler client/server waits, database connection limits and active counts,
  `pg_stat_activity` wait events, and `pg_stat_replication` synchronous state.
  Retain aggregates, not SQL text, connection strings or account data.
- Compare a bounded read-only `SELECT 1` through the affected existing pool with a
  fresh connection to the same database endpoint. An unrelated health probe or
  different endpoint is not an equivalent comparison.

If only existing connections stall, investigate the pool/proxy connection lifecycle
and use the operator's approved recovery procedure. If fresh connections also
stall, resolve the measured database/proxy/replication condition first. No root
cause or recovery is established until both the dependency and authenticated feed
answer again. Do not blindly raise connection limits, enable `db.stall_overflow`,
recycle control planes or alter replication. Those are separately authorized
operator changes, not steps performed by this document or its author.

## Consumer recovery check

Use the affected consumer's last **persisted** cursor and the same organization
and event-type filter. An authorized consumer operator performs this check; a Dev
key cannot prove recovery of a Production consumer.

1. Retry the authenticated GET after the two-minute maturity horizon. On a 503,
   retain the persisted cursor, honor `Retry-After`, and retry with bounded backoff.
2. Traverse successful pages using their returned cursors. Persist progress only
   after the consumer's normal durable processing succeeds; never manufacture a
   cursor from a rounded timestamp. The feed preserves sub-millisecond ordering.
3. Compare returned event IDs and amount totals with settled source events and
   already-processed IDs. Prove no missing IDs and no duplicate applied charges
   through the affected window before calling recovery complete. Repeating a GET
   is not permission to reapply a charge; use the consumer's existing deduplication.

This procedure authorizes no replay writes, billing adjustments or charge changes.

## Scoped Development checks recorded for KRTX-6155

On 2026-12-26, read-only authenticated Platinum Dev requests to this route with
`limit=1` and `limit=500` returned 1 and 500 events, respectively, with matching
first-event payloads. Resuming with the first event's cursor returned one event
excluding that ID; repeating that same cursor request returned the same page.
Only aggregate comparisons were retained. This is pagination/read-retry smoke
proof on existing Dev records, not synthetic source reconciliation, injected-503
recovery proof or verification of the affected Production sync.

Bun 1.4.2, from `apps/api`:

```text
bun test src/db/acquireDeadline.overflow.test.ts src/dbErrors.test.ts
25 pass, 0 fail, 107 expect() calls (2 files)
```

These existing tests cover pool stall routing/refusal, recovery probes and error
classification. `residentialProxy.int.test.ts` additionally contains a synthetic
feed pagination/maturity regression, but that DB-backed test was not run for this
investigation. No runtime change or new regression is claimed.
