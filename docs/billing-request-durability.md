# Reliable request settlement

This is the request-meter reliability foundation, not the OpenMeter migration or
permission to retire `billing_events`. Compute/storage settlement still uses its
existing transactional watermark path. Compute/storage accumulator-only readers,
raw-event retention, and a full billing cutover remain separate work.

## Contract

1. The proxy counts a response from the sandbox (including application errors),
   or an accepted upstream WebSocket connection. Edge rejections are not counted.
2. Before releasing the HTTP response / forwarding buffered WebSocket messages,
   it synchronously commits a SQLite WAL counter with `synchronous=FULL`.
   Org/user attribution, integer request price, UTC hour, and selected sinks are
   captured here. A later price or sink change cannot rewrite pending usage.
3. The sampler reads up to 256 pending buckets per cycle. Inside one Postgres
   transaction it locks the bucket's cumulative receipt, calculates only the
   unclaimed delta, writes the selected usage sinks, debits the ledger/wallet when
   enforcement applies, and advances the receipt. Eligibility lookup errors abort
   settlement rather than turning a failed lookup into permanently free usage.
4. Only after commit does the journal acknowledge delivery. A failure before
   commit retains the original count. A crash/acknowledgement failure after commit
   replays against the same receipt without another debit. Concurrent colours
   serialize through SQLite capture and the Postgres receipt lock.
5. API readers union legacy/raw rows with compact request receipts whose raw sink
   was off. Dual mode never counts both copies. Sandbox cost includes requests;
   org, user, sandbox and chart readers use the same request source.

Pending work is frozen while billing is disabled, not deleted. Requests arriving
while disabled are not captured. Re-enabling may settle *previously enabled*
usage; it does not bill traffic from the disabled interval. Enforcement scope is
resolved at settlement time, consistent with existing compute settlement.

## Deployment and recovery

- Apply both existing migration lanes, as CI/deploy already do: versioned Drizzle
  migrations **and** operational SQL. The operational credit-ledger unique index
  is required for business-key idempotency.
- Both systemd CP units use `StateDirectory=platinum`. Both colours on a host
  share `/var/lib/platinum/request-meter.sqlite`; it outlives release directories.
  Local development defaults to ignored `apps/api/.local/request-meter.sqlite`.
  `PT_REQUEST_METER_PATH` can select a dedicated absolute durable-volume path.
- Production startup refuses missing durable-path configuration. Startup also
  checks that the journal can be opened before binding the serving socket.
- Preserve the directory, including SQLite WAL state, when replacing a CP host.
  Drain before decommissioning; if the database is unavailable, retain the disk
  for recovery. Do not copy an actively written SQLite main file without its WAL
  or restore an old snapshot over a newer live journal. Use SQLite's online backup
  facility or stop both writers before a filesystem-level transfer.
- Do not purge Postgres request receipts while an old journal could replay them.
  Receipts grow per host/journal + sandbox + hour + price/sink combination, not per
  request or retry. Fully delivered closed-hour local buckets are deleted.
- Repeated `request flush err` logs mean pending usage needs attention. Inspect
  pending counts with `pendingRequests()`; resolve database/disk errors and allow
  retry. Never erase the journal as a way to clear an error. Pages rotate so a
  failed bucket does not monopolize ordinary, below-capacity recovery.

## Boundaries

- This survives process death/restarts with the host disk intact. It is **not** a
  replicated event log: losing an unflushed host disk can lose usage. OpenMeter
  or a durable remote event transport is still a separate architectural step.
- Full-sync capture adds local disk latency to the proxy event loop. Measure
  representative Linux CP disk latency/load before rollout. Disk write failure
  returns HTTP 503 or closes WebSockets with 1011, rather than silently accepting
  unrecorded usage. The guest may already have performed a side effect: do not
  transparently replay application requests on this error.
- Counts/charts are attributed to UTC hours, including recovery across month
  boundaries. Arbitrary intra-hour cutoffs are hour-granularity estimates.
- This PR does not repair historical undercounts/unpaid requests, change prices,
  enable enforcement, drop old tables, or make all accumulator-only compute
  reports ready for cutover.

## Reproducible local checks

Use a dedicated local database, migrate both lanes, and run each test file in a
separate Bun process (matching CI). Key suites:

- `requestJournal.test.ts`: SIGKILL durability, shared-colour capture, concurrent
  acknowledgement, hourly/price/mode separation.
- `requestMeter.crash.int.test.ts`: real loopback TCP proxy and Postgres; five
  successful HTTP responses, SIGKILL before flush, restart/replay, exactly one
  35-microdollar wallet charge at seven microdollars per request.
- `requestSettlement.int.test.ts`: concurrent/replayed settlement, failed ledger
  write rollback, failed local acknowledgement, original price/month/sinks,
  request total parity, disabled freeze, missing-org recovery and bounded backlog.
- `requestMeter.failure.test.ts` and `sandboxProxy.wsmeter.test.ts`: capture-failure
  handling on HTTP and WebSockets. Existing billing/credit/proxy suites cover the
  surrounding compute/storage settlement and transport regressions.
