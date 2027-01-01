# Bounded database wait sampling

This diagnostic does not establish or fix the Apps freeze root cause. The
existing error-triggered `dbBlockers.ts` snapshot starts after a SQL timeout;
a five-second wait can finish before that snapshot. The opt-in sampler observes
wait classes while they are happening, without collecting query text.

## Owner and activation

Platinum's release/operator owner owns activation and the existing database
provider account. Engineering owns this source change and its tests. There are
no new grants, credentials, tables, files, destinations or paid services.

`flags.db_wait_sampling_until_ms` defaults to **0 (off)**. The existing audited
admin config API accepts an absolute epoch-millisecond expiry no more than one
hour away. An operator can start a short window through the existing credential
on each relevant regional control plane:

```text
PUT /internal/admin/config/flags.db_wait_sampling_until_ms
{"value": <current epoch milliseconds + 600000>}
```

The example is ten minutes, not an instruction to enable Production. Disable
with the same call and `{"value":0}`. Config refresh propagates within the
existing approximately 20-second refresh interval; the writer updates locally
at once. The sampling loop independently checks expiry every tick. Invalid
future windows are refused even if written outside the admin API.

A region leader samples every two seconds; followers do not sample. Each tick
shares the existing `BLOCKERS_DB_MAX=1` collector connection and admission lock
with error-triggered snapshots. A busy collector is skipped, never queued and
never sent to the request pool. Its transaction is read-only, with a 500ms local
statement timeout and a one-second outer deadline. On outer timeout the socket
is closed and admission remains closed for the 500ms server budget before a
replacement is opened. TCP close alone is not instant server cancellation.
Disabling, expiry, loss of leadership or shutdown discards a pending result;
it does not cancel other sessions. There are no backend-termination calls.

## What leaves PostgreSQL

Only fixed pool/state/wait categories, counts, maximum query ages, total blocked
sessions, distinct blocker count and hidden-row count. No query text, relation
names, PID, user, org, address, application name or error message is returned.
`pg_blocking_pids` is evaluated only for active lock waiters. An existing role
that cannot see another role's activity reports `hidden`, not a guessed state.
Do not add `pg_read_all_stats` or a superuser grant to improve coverage.

A local ring retains at most 1800 samples and 4MiB of serialized sample payload
(whichever fills first). JS object overhead is additional, not a 4MiB RSS claim.
Oldest samples are evicted. History is process-local, not replicated or durable;
a restart or leader change loses the old process's history. Expired history can
be read until disable/restart/eviction. A disabled flag makes the read return 404.

The existing admin-only read path has a local branch:
`GET /internal/admin/metrics.json?dbWait=1`. It performs no database read and sets
`Cache-Control: no-store`; other metrics requests remain unchanged. Read the
leader directly with existing operator access: a load-balanced follower can
return empty history. There is no fleet export or new public endpoint.

The existing control-plane log gets one sanitized `[db.wait]` line at most every
30 seconds **only while a lock or meaningful active non-client wait is observed**.
Idle/ClientRead alone does not log. No new log destination or retention setting
is introduced. Errors and busy ticks remain numeric/status-only local samples.

## Proof and limitations

`apps/api/src/dbWaitSampling.int.test.ts` uses real PostgreSQL and owned advisory
locks. It holds a lock for five seconds at 0/900/1900ms offsets relative to the
sampler cadence and asserts capture at every offset, blocked/blocker counts and
query-free output. It tests a real statement timeout, outer socket deadline,
shared collector no-queue admission, recovery and at most one collector backend.
An optional local unprivileged role proves hidden rows without stats grants.
Unit tests cover off/expired/nonleader cases, single flight, result discard,
shutdown, bounded history and wait-only log throttling. The registered Giga check
reads the real admin path but never activates collection or creates a live wait.

Two-second polling is not a continuous trace. Shorter waits, an event-loop pause,
collector contention, unseen roles, a database/network outage or a leader handover
can miss a burst. Client pool acquisition, ingress queues and network/proxy delay
are not established by PostgreSQL wait classes. A local fixture's timings are
not Production overhead or a PlanetScale performance claim.

## Cost and rollout boundary

Off means zero sampling database reads. An enabled hour permits at most 1800
transactions per region leader, each with BEGIN, local timeout setup, one aggregate
and COMMIT; no new pool slot beyond the collector's existing maximum of one. This
is not an extra connection per tick. The query scans current database activity,
not application tables; cost grows with connected backends. Measure on the target
and stop if its overhead is unacceptable. The 500ms statement budget is a ceiling,
not an acceptable sustained operating cost.

Before enabling on Production, its operator must confirm the existing role's
visibility, the exact regional process/read path, current provider billing and
existing log retention. Prefer the already-paid provider query-insights/activity
view when it can answer the question; verify its actual sampling/retention with
the provider rather than assuming it captures a five-second burst. No provider
query-insights availability or permission is established by this PR.

This change authorizes no resize, paid tier, new retention/storage/export,
Production activation, deployment or promotion. Any paid option needs an actual
provider quote identifying the current plan and region, requested shape,
hourly/monthly prorated compute delta, storage/IO/egress/log charges and billing
start/stop rules, followed by separate approval. No cost saving or dollar amount
is claimed. Source may merge through Platinum's normal gate to Development only;
release/promotion proof and Production activation remain separate operator work.
