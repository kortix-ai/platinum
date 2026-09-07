# Internal request metering

Request metering aggregates proxy usage in process memory and settles it into Postgres.
This document describes engineering behavior, limits, and recovery.
It is excluded from the documentation site, search, and LLM corpus.

## Capture and classification

The control plane reserves aggregate capacity before it contacts the host edge.
The reservation freezes attribution, UTC hour, price, write mode, and enforcement policy.
Organization internal status comes from the routing lookup and follows its cache lifetime.
Configuration changes affect later reservations; they never reprice existing work.

A guest HTTP response counts once, including application errors and streaming responses.
Edge rejections and failed upstream connections release reservations without counting.
The edge waits for guest WebSocket acceptance before sending its own upgrade response.
An accepted upstream WebSocket counts once; reconnects count as separate accepted connections.
This classification requires the matching edge change; older edges can accept before a guest connection fails.
Closing a stream after its response headers does not undo its request count.

Disabled mode creates no new counts. A reservation completed while disabled is released without counting.
Earlier captured work continues settling under its frozen policy, including during disabled mode.
There is no retroactive charge for requests served during a disabled interval.

## Atomic settlement and retry

Each stream contains separate active counts and one immutable pending batch.
A stream identifies one process, sandbox, organization, user, UTC hour, price, and billing policy.
The batch freezes its previous acknowledged quantity and new cumulative quantity.
Requests arriving during settlement increase active counts without changing the pending batch.

One transaction locks the cumulative receipt and commits all applicable writes:
usage events, organization and user accrual, credit ledger, wallet balance, and receipt advancement.
Accumulator-only usage reads its receipt; events and dual modes read their event rows.
Readers never add both representations of the same requests.
Charges and usage retain their original period even when settlement happens later.

An uncertain COMMIT result leaves the identical pending batch available for replay.
The receipt prevents a second event, accrual, or debit after a successful COMMIT.
Concurrent local flush calls share one promise. Postgres serializes concurrent receipt attempts.
A receipt mismatch fails explicitly instead of reconstructing a batch from current configuration.

The regular sampler flushes active usage every 60 seconds.
A one-second pump retries due batches and drains aggregates older than 60 seconds.
Each pass attempts at most 256 streams and starts no work after its five-second budget.
Queries have a two-second statement timeout and a 500-millisecond lock timeout.
A private single-connection settlement client has a three-second transaction deadline.
On expiry it destroys only its own connection, then reconnects on the next attempt.
The database budget includes this extra connection without reducing configured capacity for other control loops.
A running transaction can outlast the pass budget; shutdown has a separate absolute deadline.

Failed streams back off for 1, 2, 4, 8, 16, 32, then 60 seconds.
The pump does not bypass backoff. Organization round robin prevents one tenant from owning every attempt.
Failures retain their batches indefinitely while the process remains alive.
Diagnostics include active and pending quantities, reservations, age, attempts, failing streams, and rejected admissions.
A rate-limited sample identifies up to five failed stream and organization IDs with sanitized failure categories.

## Memory limits and overload

The process holds at most 10,000 aggregate streams and 1,000 streams per organization.
Each stream holds counters and at most one frozen batch, rather than a list of individual requests.
In-flight proxy calls hold short-lived reservation handles that release on completion or failure.
An expired, fully acknowledged hourly stream is removed during periodic sweeping.

At capacity, an existing stream can keep aggregating while new stream admissions fail explicitly.
HTTP receives 503 before upstream contact. WebSocket forwarding closes before dialing its upstream.
The numeric limit is one billion cumulative requests per stream; unsafe configured prices also reject admission.
A fully acknowledged stream can rotate its receipt at that numeric limit.
Pending counts are never evicted to admit another request.

Sustained outages can fill the stream limit as hours and policies change.
Overload then reduces proxy availability until settlement frees expired streams.
These defaults require representative workload validation before any capacity claim.
An operator should investigate growing age or repeated admission refusals before the hard limit.

## Shutdown and recovery

Shutdown stops metering admission after the server's traffic drain and joins any running flush.
It drains for at most five additional seconds and reports any remaining work.
A shutdown deadline cannot guarantee settlement during an outage.
An abrupt exit loses all unpersisted active counts and pending batches.

Sandbox deletion does not remove captured attribution or prevent settlement.
A missing organization blocks its batch and remains visible in backlog diagnostics.
Restore the same organization identity through an approved recovery procedure before retrying.
Do not remap its usage to another organization or silently drop the batch.
Permanent organization deletion currently requires an explicit accounting and process-loss decision; no export/reassignment tool exists.

## Receipt growth and retention

Postgres holds one cumulative receipt per process, attribution, UTC hour, and billing policy stream.
Normal sampling updates that receipt instead of inserting a receipt every minute.
Process restarts, changed policies, and numeric-limit rotations create additional receipts.
Accumulator-only receipts also provide historical request quantities and prices for usage views.

Events mode and dual mode still create one event per successful nonempty settlement.
Enforced positive-price settlement still creates a credit-ledger row per debit.
Their row growth remains proportional to settlement frequency and active streams.
No automatic receipt, event, or ledger retention policy is introduced here.

Never delete a receipt while its process could replay a pending batch.
Deleting accumulator-only receipts also deletes the source of historical request reporting.
Archival requires replacement reporting, replay fences, reconciliation, and a tested restoration procedure.

## Migration compatibility

The original `0070_request_watermarks` SQL, timestamp, and snapshot remain unchanged.
Read-only checks found no receipt table or matching migration in Development or Production.
Staging rejected the read-only check, so its application state remains unverified.
Local drafts may already contain the migration; the forward change preserves their receipts.
The nullable policy columns distinguish legacy receipts without inventing historical enforcement settings.
New processes use new receipt identities and always write both policy columns.

This PR lands independently of #925: current main ends at 0069, so request receipts
use 0070 and their forward policy migration uses 0071. The policy migration was
named 0082 in the initial draft; only its filename, journal tag, and snapshot
filename change. Its SQL bytes, hash, timestamp, and snapshot identity remain
unchanged, so a database that applied the initial draft does not replay it.

Unmerged branches do not reserve migration slots on main. When #925 is ready,
rebase and reconcile its migrations against the then-current main, starting after
this chain (0072 if no other migrations have landed). Its pending migrations must
also have timestamps above main's applied watermark; numeric renaming alone does
not prevent Drizzle from skipping older entries. Regenerate its combined snapshot
and prove main-to-branch upgrade with the complete-journal gate. Do not rewrite
SQL hashes or timestamps already applied in any environment: if a draft was
applied, establish that ledger's state and an explicit forward reconciliation.
No #925 code or migration is required or included by this billing change.

## Known limitations and future work

We accept crash loss from in-memory counters and pending retry batches.
Loss can exceed one sampling interval during database outages; there is no guaranteed one-minute cap.
Track measured loss and financial impact in [issue #933](https://github.com/kortix-ai/platinum/issues/933).
This implementation provides retries while alive, not crash durability or complete billing readiness.

Durable capture remains a future option. SQLite is one candidate, not a committed choice.
Reconsider it only with measured loss, disk and backlog safeguards, and explicit recovery procedures.
Representative traffic, outage, restart, and recovery load tests must support any future choice.
Do not add a persistent capture service without a separate engineering decision.
