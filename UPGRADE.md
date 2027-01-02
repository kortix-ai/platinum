# UPGRADE.md — rollout, versioning & contingency

How we ship new code without dropping users. Companion to `DEPLOY.md` (first
provisioning) and `OPS.md` (day-2 operator reference). Read this before any
production rollout.

## Target topology

| Layer | Who runs it | HA model |
|---|---|---|
| **Postgres** | Managed (PlanetScale / Neon / RDS-style) | Vendor: replicas, PITR, failover, pooling. Not our box anymore. |
| **Control plane (CP)** | PaaS / containers behind an LB | **Blue-green**: ≥2 stateless instances, traffic shifted by the LB. |
| **Sandbox hosts** | **We manage** (bare-metal/VM fleet) | **Rolling**, drain-based. host-agent + Cloud Hypervisor + edge-proxy. |
| **Guest agent (invm-agent)** | **We manage** | Baked into rootfs templates; reaches fleet via template rebuild. |

The CP is already architected for N concurrent instances (`leader.ts` advisory
lock gates the singleton workers; the HTTP layer is safe to double-run). Moving
PG to a managed service removes the last hard single-CP coupling (the
localhost-only DB). So blue-green CP is viable **once migrations are
expand-contract** (below) — that is the one cardinal prerequisite.

## Versioning & compatibility contract

- **One commit = one version across all three artifacts.** Release version is
  `git:<short-sha>`, stamped at build time: CP via `PT_SOURCE_VERSION`;
  **host-agent via `-ldflags -X main.agentVersion`** → reported in `register()`
  on every startup, so `hosts.agent_version` reflects the **actual running build
  after a rolling upgrade** (was a no-op: `agentVersion` used to be a `const`,
  which the linker silently can't override, so every host reported `0.1.0`).
  invm-agent is **not** binary-stamped — it's baked into rootfs templates, so its
  version is the template's; track it there, not on the binary. Tag releases
  `vX.Y.Z` for humans; the sha is the source of truth.
- **Wire protocols are additive-only.** CP↔host-agent (heartbeat / command
  poll-complete) and the snapshot/CAS formats already follow this and it MUST be
  preserved:
  - New fields: always `optional`. Never make an existing field required or
    change its meaning in a release that must interop with the other side's old
    version.
  - New command `op`: an old host-agent that doesn't implement it fails the
    command gracefully (retry → `failed`), it does **not** crash. So for any
    feature that adds a new `op`, **roll hosts before (or with) the CP.**
  - Snapshot signature `payload_v` and CAS `ManifestVersion` are explicit version
    fields with cross-version read invariants — keep them at `1` until a real
    breaking change, then bump + dual-read.
- **Skew window:** support CP and host-agent within one minor version of each
  other at all times (a rolling host upgrade always implies transient skew).

## The cardinal rule: expand-contract migrations

Blue-green = two CP versions live against **one shared managed DB**. Every schema
change must be safe for **both** the old and new CP simultaneously.

**Tooling (done):** the deploy path no longer runs `drizzle-kit push`
(diff-and-apply, destructive, untracked — was the #1 rollout hazard).
`infra/migrate.sh` now runs `bun apps/api/src/db/migrate.ts`: versioned,
expand-only migrations committed to the repo, tracked in
`drizzle.__drizzle_migrations`, idempotent on re-run. The existing prod DB is
**adopted at the baseline** on first run (its 0000 ledger row is inserted
without re-executing the CREATEs — no data touched). Authoring a change:

```
cd apps/api && bunx drizzle-kit generate --name <change>   # writes drizzle/migrations/NNNN_*.sql
# review the SQL by hand — generate is a starting point, not gospel; only ever expand
```

`drizzle.config.ts` points at **both** `db/schema.ts` and `auth/schema.ts` so the
generated SQL is self-contained (the Better-Auth `bauth_*` tables are FK targets;
omitting them made the old generate output fail on a fresh DB). `db:push` remains
in package.json as a **local-dev-only** escape hatch — never the deploy path.

Apply via the managed-DB's safe path (PlanetScale deploy request / Neon branch /
a gated CI migrate step) **before** the new CP color goes live, and only ever
expand:

| Phase | Release | Allowed | Forbidden |
|---|---|---|---|
| **1. Expand** | N | `ADD COLUMN` nullable / `CREATE TABLE` / `CREATE INDEX CONCURRENTLY` / new nullable FK | dropping, renaming, narrowing, `NOT NULL` on existing data |
| **2. Migrate** | N | new CP reads+writes the new shape, still tolerates old rows; backfill in batches | — |
| **3. Contract** | **N+1 or later** | drop/rename the old column **only after** every CP is on N and the rollback window has passed | dropping in the same release that added the replacement |

Rule of thumb: **a column is never added and removed in the same release.** A
rename is `add new → backfill → dual-write → cut reads → (next release) drop old`.

### Indexes on hot tables, and what a lock_timeout abort means

Everything in `apps/api/drizzle/migrations/` is applied by `src/db/migrate.ts`
inside **one transaction** for the whole pending batch. Two consequences:

- A plain `CREATE INDEX` on a big, constantly-written table holds its lock for
  the full build and blocks every writer meanwhile.
- `CREATE INDEX CONCURRENTLY` is illegal inside a transaction block (25001), so
  it cannot be the fix *in that dir*.

So an index on any table that already exists goes in the hand-applied dir,
`apps/api/migrations/<YYYY-MM-DD>-<name>.sql`, as
`CREATE INDEX CONCURRENTLY IF NOT EXISTS`, preceded by a cleanup that drops an
INVALID copy of that index (a cancelled concurrent build leaves one, and
IF NOT EXISTS would skip it forever; see
`2026-10-28-volume-commits-index-pending-rebuild.sql`). CI enforces this
(`apps/api/src/db/lint-migrations.ts`, run by the db-migrations lint job) for
every table, not a list of hot ones. An index on a table CREATEd in the same
file is exempt: it has no rows and no other session can see it.

Both lanes run with `statement_timeout = 0` for their own session (the 30 s cap
lives on the database role), the hand lane through
`infra/scripts/apply-hand-migrations.sh`, which also fails the deploy, before
the swap, if any index is left invalid. A deploy migrates every region's
database before any region swaps.

`drizzle-kit generate` will emit the `CREATE INDEX` into the drizzle dir anyway.
Delete that one statement from the generated file **before the PR merges** (the
immutability job binds merged files only) and re-home it in the hand dir. Leave
the index declared in `schema.ts` and keep the regenerated meta snapshot as-is,
so the drift job stays quiet: only the emitted SQL statement moves.

**Order when a new column and its index split across the two dirs.** You cannot
index a column that does not exist:

1. `bun run db:migrate`: the drizzle migration adds the column.
2. `psql -f apps/api/migrations/<file>.sql`: builds the index.
3. Deploy. Its own migrate step is then a no-op.

The CI shadow-db job applies the two dirs in that same order. Skipping step 2
ships an unindexed column: slow queries rather than an outage, but nothing will
remind you.

Run `CREATE INDEX CONCURRENTLY` against the **direct (non-pooled)** endpoint.
Prod's `DATABASE_URL` is the pooled one and a long build pins one pooler server
connection for its whole duration. If a concurrent build is interrupted it leaves
an **INVALID** index behind, which `IF NOT EXISTS` then skips forever: the remedy
is `DROP INDEX CONCURRENTLY <name>;` and a rebuild, never a new drizzle migration.

`2026-10-23-sandboxes-org-live-count-index.sql` adds the compact
`sandboxes_org_live_count_idx` for exact paginated totals. The ordered-page
index stays in place; stopped, archived and failed rows still count until
soft-deleted. Drizzle `0149` records its metadata, while the hand lane performs
the concurrent build. Verify the hand lane completed before attributing a count
latency change to this release; no query or API response contract changes.

`2026-10-23-sandboxes-worker-associations-index.sql` adds the distinct sparse
`sandboxes_worker_associations_idx` on `(org_id, worker)` for the public Workers
`cellCounts`/`cellsOf` predicates: undeleted rows with a non-null Worker,
**regardless of runtime or state**. Public create validation is not a database
constraint. Do not substitute `runtime = 'cell'` or replace the upstream
`sandboxes_cells_idx`, which serves the admin runtime-cell inventory. Drizzle
`0152` records metadata only; run the concurrent hand lane before deployment and
verify `pg_index.indisvalid`.

The initial local experiment on 2026-10-23 used the actual Workers HTTP router, a migrated
PostgreSQL 16 database with 200,000 wide sandbox rows/current indexes, real
MinIO, and isolated Linux arm64 Bun 1.4.2. The target org had 50,000
unassociated rows and 200 associated rows across four states and both
cell/microvm runtimes. Foreign associations, soft-deleted rows, null Workers
and an invalid-name association were retained. Healthy A/A preceded fixed
100-arrivals/s ABBA: all 3,200 measured responses matched exact inventory and
all 640 competing unassociated-row writes completed without retries or drops.
Scheduled-arrival HTTP p95 was A1 5,880.94 ms / B1 4.49 ms / B2 4.67 ms /
A2 5,457.40 ms; the baseline saturated, so these are queue-inclusive load
results, **not** an unsaturated latency or fleet-wide improvement claim.
Maximum dispatch lag was 10.60 ms. Writer p95 was A 11.53/11.65 ms versus
B 8.18/8.81 ms. Separate HTTP member identity/state, tenant, soft-deletion and
DELETE-409 guards passed before, with and after reversing the candidate.

Diagnostic count plans changed from a parallel sequential scan (33,410 shared
buffers, 23.41 ms) to an index-only scan (8 buffers, 0.133 ms); member lookup
used the same sparse index. Its 16 KiB was 0.0056% of the baseline 293.6 MB
total relation footprint. Storage and B-tree maintenance scale with live
associations, not with all sandbox history: insert/delete/reassociation pays
an additional index write. There is no included state/identity payload or new
indexed state column. The write guard covers unassociated updates, not the
worst-case association churn rate. Raw preregistration, every arrival, plans,
oracles and verdict are retained in the run artifact
`pt-worker-association-20261023`; Darwin native HTTP remains unqualified.
That first experiment is **INVALID for strict acceptance**: its preregistered
zero-owned-row cleanup readback was not obtained before physical teardown.
The timed-out DELETE and correctly refused TRUNCATE remain in the raw record;
resource destruction does not retroactively satisfy that missing assertion.

A fresh preregistered replication, `pt-worker-association-20261023-v2`, preserved
the dataset, objective, arrival rates, A/A and ABBA sizes, API oracles and
performance guards; only fixture cleanup changed. Its strict acceptance is
**held**: A/A p95 ratio was 1.041, all 3,200 ABBA responses and 640 competing
UPDATE completions were accounted exactly once, with maximum dispatch lag
14.55 ms, but each writer recorded SQL completion without checking affected
rows or independently reading back the expected value. That is not verified
mutation/state proof; the original timing and successful cleanup remain
retained without rescoring. The old producer also lacked a no-premature-
dispatch guard against timer rounding.
Queue-inclusive HTTP p95 was A1 5,784.73 ms / B1 3.70 ms / B2 3.68 ms /
A2 6,281.40 ms; writer p95 was A 11.10/13.44 ms versus B 7.25/7.34 ms.
The same saturation, sparse-workload and non-fleet limits apply. Diagnostic
count plans used 33,410 versus 8 buffers; the candidate remained 16 KiB.

V2 cleanup committed 400 normal DELETE batches of 500 sandbox rows, retaining
the production hard-delete trigger and all 200,003 audit/tombstone rows
(200,000 distinct hard deletions). Independent readbacks proved zero owned
sandbox/Worker-association/template/organization rows and missing recorded
storage keys **before** destroying the dedicated database. All owned containers,
network and three provenance-recorded data volumes were then independently
absent; private credential files were removed. No TRUNCATE, disabled trigger
or retained-audit deletion was used. Initial prefixture readiness/setup failures
remain in the V2 artifact, separate from the admitted timing epochs.

V3, `pt-worker-association-20261023-v3`, corrected that owning measurement gap
without changing source/index, dataset, HTTP workload, rates, phase sizes or
acceptance thresholds. Every scheduled writer required exactly one
`UPDATE ... RETURNING id,error_message` row and an independent SELECT through
a separate pool matching the exact ID and epoch-qualified value. The same
extra verification reads ran in every arm and count toward writer latency.
Timer delays round upward and recheck the monotonic deadline before dispatch;
fixed original deadlines remain, and any premature dispatch is rejected.

V3 passed strict scoped acceptance: A/A p95 ratio 1.223; all 3,200 ABBA HTTP
responses and 640 independently verified mutations accounted exactly once
(800 additional HTTP / 160 verified mutations in A/A), zero oracle errors,
no premature dispatch and maximum dispatch lag 31.60 ms. Queue-inclusive
HTTP p95 was A1 5,594.07 ms / B1 5.54 ms / B2 5.52 ms / A2 5,550.68 ms.
Writer p95, including independent readback, was A 20.81/16.85 ms versus
B 10.05/10.71 ms. Diagnostic count buffers remained 33,410 versus 8; the
index stayed 16 KiB. Baseline saturation and all non-fleet limits still apply.
V3 also repeated the complete bounded/audited cleanup above: exact zero owned
model/key readbacks before teardown, 200,003 audit/tombstones retained until
database destruction, then independent absence of all owned containers,
network and three volumes, with private credential files removed. V1/V2
remain retained with their original qualification failures, not rescored.

A cleanup-only `parent_id` FK-support index was created **after** the final
comparative epoch; it is not part of this candidate or any measured HTTP epoch.
Its separate diagnostic plans and source references are retained with the
cleanup record. The unindexed self-FK probe scanned 33,373 buffers versus 2
after indexing; those cleanup-only numbers did not qualify that earlier HTTP
candidate for a hard-delete performance claim.

Deletion audit migration `0153` adds nullable descriptor and bucket locators
and updates the existing tombstone/hard-delete recording function. It changes
neither trigger firing rules nor 30/90-day retention. Existing history remains
NULL where those locators were never recorded; do not backfill it from today's
storage configuration. This transactional migration creates no hot-table index.
That audit-only correctness release did not include the then-unqualified
parent-FK experiment.

`2026-10-24-sandboxes-parent-fk-index.sql` is a separately qualified follow-on.
It adds `sandboxes_parent_fk_idx` on `(parent_id) WHERE parent_id IS NOT NULL`.
The self-FK's `ON DELETE SET NULL` action must find **all** children, including
soft-deleted rows and rows in other organizations. Keep the existing
`sandboxes_parent_idx` live-child inventory index: its `(org_id, parent_id)`
key and live-row predicate serve a different query and cannot cover this check.
No organization, state, runtime or deletion-state restriction belongs on the
FK-support index; no purge/failed-start predicate or 30/90-day retention changes.

Drizzle `0154`, generated from audit migration `0153`, records metadata only.
Run the concurrent hand file against the direct endpoint, outside the
transactional migrator, before deployment; verify `pg_index.indisvalid` and
`indisready`. If an interrupted build leaves an invalid index, drop only that
invalid index concurrently and rerun the hand file: `IF NOT EXISTS` will not
repair it. Non-null parent inserts, parent changes and deletes pay the
additional B-tree maintenance cost; null-root rows occupy no index entries.

The separate FK V3 experiment admitted A/A (p95 ratio 1.050) before ABBA.
Its one registered objective was at least 50% lower **DB DELETE+RETURNING
round-trip p95** in both pairs, using the SQL captured from the unmodified
production purge export. It did not measure the held-count query, asynchronous
S3 completion, public API latency or fleet behavior.

| Arm | DELETE p95 (ms) | Writer p95 including independent readback (ms) |
|---|---:|---:|
| A1 | 1,336.73 | 8.68 |
| B1 | 247.72 | 10.08 |
| B2 | 254.00 | 11.94 |
| A2 | 1,376.88 | 9.84 |

The two DELETE pairs improved 81.47% and 81.55%. Writer p95 **increased**,
but remained inside the registered per-epoch 50 ms and paired guards; this is
not an all-latencies-lower or statistical/global WIN claim. Every epoch kept
20 samples, 800 verified writes and 20 independently absent sample databases.
All 120 samples began from equivalent 200,000-row clones; all 4,800 mutation
RETURNING/separate-SELECT oracles and native-microsecond row/child/retention/
audit guards passed. Maximum dispatch lag was 44.001 ms, with no early, late,
over-4-second or dropped operations. The index stayed 16 KiB; sandbox relation
growth was 0.0053%.

These were isolated five-second load windows with variable setup gaps:
40 writes at 50 ms offsets in the first two seconds (20/s burst, 40% duty,
8/s window average), with the purge at +500 ms. All sample and plan clones
used native `FILE_COPY` pre/post-checkpoint completion before identical
read-only full-row warmup and clock publication. Durability, planner, pool and
resource settings stayed unchanged. PostgreSQL-native JSON retained timestamp
microseconds; a committed +1 microsecond/same-millisecond child mutation was
rejected by the same full-row validator. Prior setup/delivery-invalid attempts,
the zero-row timestamp-bind control and diagnostic-only clone probes remain
retained and unqualified, not rescored.

Separate actual-DELETE EXPLAINs attributed 1,077.429 / 3.214 / 1,064.201 ms to
the parent self-FK's 19 trigger calls before/with/after the index. They do not
expose the internal RI statement's plan. The separately prepared external
lookup is **only an analogous planner diagnostic**, not proof of that internal
plan. Full raw epochs, all writes, plans, source bindings, controls and
independent audit-retaining physical cleanup are retained in
[`2026-10-24-purge-parent-fk-v3`](research_notes/autoeng-loop/improvement-evidence/2026-10-24-purge-parent-fk-v3/result.json).

**lock_timeout.** The migrator sets `SET LOCAL lock_timeout` (default `10s`,
override with `PT_MIGRATE_LOCK_TIMEOUT`, forwarded by `infra/deploy-bundle.sh`)
as the first statement of the migration transaction. It bounds how long a
statement **waits** for a lock, never how long it **holds** one: it does not make
migrations un-stallable, it only stops the migrator from parking a waiter behind
someone else's long transaction while every conflicting query queues behind us.
The lint above is the part that prevents the stall.

On abort you get SQLSTATE `55P03` and an `[migrate] ABORTED` message with a
`pg_stat_activity` query to find the blocker. Nothing was applied: the batch
rolled back and the ledger is unchanged, so a re-run is a clean retry, and the
deploy stops **before** the blue-green swap. Caveat with more than one CP node:
`deploy-bundle.sh` loops over `CP_HOSTS`, so an abort mid-loop leaves nodes
before it already swapped: a heterogeneous fleet, not "all old". Unlikely (the
second node's migrate is a no-op) but not a guarantee. Retry with
`PT_MIGRATE_LOCK_TIMEOUT=60s` once the blocker is gone. Usual suspects are a psql
session left idle in transaction and autovacuum-to-prevent-wraparound.

Note `statement_timeout` is deliberately left unset on the migrate connection:
the two knobs face opposite ways, and a legitimately long index build must not be
killed mid-flight.

For a database that has never run `0010_per_user_spend_limits.sql`, pre-create
its index out of band first:
`CREATE INDEX CONCURRENTLY IF NOT EXISTS bill_user_ts_idx ON billing_events (user_id, ts);`
after which the migration's `IF NOT EXISTS` is a no-op. Irrelevant on a fresh
empty DB.

## CP rollout (blue-green)

Preconditions: migration for this release is **expand-only** and already applied;
green image built and version-stamped.

1. **Migrate** (expand) against managed PG. Old CP (blue) keeps serving — the
   change is backward-compatible by construction.
2. **Deploy green**, don't take traffic yet. Health-gate: `GET /health` 200 **and**
   `GET /status.json` overall != major_outage **and** version header == new sha.
3. **Shift traffic** blue→green at the LB (gradual or cut). Both colors serving
   concurrently is safe (leader lock keeps reconciler/billing single-owner).
4. **Drain blue**: `SIGTERM` → it 503s new requests with `Retry-After`, finishes
   in-flight (30s), `/health` stays 200 until exit. Keep blue **warm** (don't
   destroy) for the rollback window.
5. **Soak** (e.g. 15–30 min): watch error rate, `/status`, canary pair (below).
   Then decommission blue.

**Rollback:** shift the LB back to the still-warm blue. Safe because the
migration was expand-only → blue is still schema-compatible. This is the whole
point of expand-contract: **rollback never needs a down-migration.**

**Single-box zero-downtime is already shipped — no external LB required.** The
CP deploy (`deploy-bundle.sh` → `infra/cp-swap.sh`) runs blue-green on the one
box via `SO_REUSEPORT` (`reusePort:true` in server.ts): the new color binds
`:3000` alongside the old, is health-gated on its private port, then the old
color is drained (SIGTERM → 503 + finish in-flight + WS `1012` + exit). `:3000`
is never unbound, so there is **no refused-request gap** — proven on prod:
406/406 + 151/151 probe samples `200` across the cutover and a blue→green swap,
and the canary pair logged **zero new HTTP failures** through three deploys.
`PT_DB_POOL_MAX=40` keeps two colors under PG `max_connections=100` during the
overlap. WebSockets get a clean `1012` close and reconnect to the already-live
new instance (sub-second; the session re-establishes, it does not transparently
survive — that would need cross-instance session handoff, deliberately not built).

When PG eventually moves managed + multi-box, the same expand-contract +
blue-green discipline applies, with an external LB doing the connection-drain /
retry-on-refused across boxes.

## Host rolling upgrade (self-managed)

### A. host-agent / invm-agent code roll — non-disruptive today

Pushing host-agent code does **not** kill running sandboxes: `KillMode=process`
+ Cloud Hypervisor runs in its own `systemd-run` scope under `pt-vms.slice`
(reparented off host-agent) + `recoverRunningVMs()` re-adopts every VM from disk
on startup. Only a ~1s vsock blip (exec/file ops) during recovery.

Procedure — **one host at a time, health-gated**:
1. `infra/deploy-hosts.sh pt-hN` (rsync + install binaries + restart unit).
2. **Gate before next host:** host returns to `state=ready` AND its VMs are
   re-adopted (not just `systemctl is-active`). Abort the roll on failure — do
   not proceed to the next host.

`deploy-hosts.sh` is now **health-gated and abort-on-failure**: after each
restart it verifies, from the host, that (1) host-agent is active, (2) the live
`cloud-hypervisor` process count did not collapse — a drop proves the restart
killed VMs (KillMode/systemd-run misconfigured) — and (3) the agent logged
`recovered N in-flight VMs` (re-adoption ran). A host that fails the gate aborts
the whole roll; it no longer warns-and-continues onto the next host. The VM-count
guard tolerates ±1 organic churn and hard-fails on a collapse.

### B. Regional cache-agent roll — no re-enrollment

Build the stamped Linux binaries, then roll already-enrolled cache nodes one at a
time:

```sh
infra/build-host-binaries.sh
infra/deploy-cache-nodes.sh cache-node-a cache-node-b
```

The roll replaces only the binary, base unit, and failure-alert wiring. It preserves
the node heartbeat credential, grant keyring, TLS files, capacity-derived memory
drop-in, and cached chunks. It never mints or consumes an enrollment token.

Each node must pass `systemctl is-active`, loopback `/readyz`, effective `MemoryMax`,
`OnFailure`, and exact binary-SHA gates before the script advances. Failure aborts the
remaining fleet. Clients fail open to Object Storage during the brief restart.

Use explicit SSH targets, `PT_CACHE_NODE_FLEET`, or a local ignored
`infra/cache-nodes.fleet`. Do not mix cache nodes into the compute-host fleet. They
have a separate service, credential, health model, and no sandbox workload to drain.

### C. Full host maintenance (OS / kernel / hardware) — drain & evacuate

1. **Cordon:** `POST /v1/hosts/:id/state {"state":"draining"}` → scheduler stops
   placing new sandboxes there (`scheduler.ts` filters `state='ready'`).
2. **Capacity pre-check:** confirm the rest of the fleet can absorb this host's
   VMs before moving anything.
3. **Evacuate:** for each sandbox on the host: stop it, `POST
   /v1/sandboxes/:id/migrate {"target_host_id":"…"}`, start it. The move takes
   only a stopped sandbox (409 `sandbox_not_stopped`) and answers 409 until the
   stop's snapshot is in S3: send it again then. The VM is down for the move
   (not live migration). Volume-attached
   sandboxes can't migrate (single-host-pinned) — detach first or schedule their
   downtime explicitly.
4. **Reboot / replace** the host. 5. **Uncordon:** `state=ready`.

> Gap to close: evacuation is **manual, per-sandbox** today. The intended
> improvement is a reconciler step that auto-migrates VMs off any `draining`
> host (with the capacity pre-check). Documented, not yet built.

### Unplanned host loss (the contingency that already works)

Host goes silent → reconciler marks `lost` (5 min) → after a grace window
(`HOST_LOST_GRACE_MS`, ~10 min) each sandbox is **restored from its S3 backup**
onto a fresh host (`sandbox.restore_from_backup`) **if** `backup_interval_min>0`;
otherwise it's flipped to `failed-start` (data lost). **Fleet policy: every
persistent sandbox that matters must have continuous backups enabled** — that is
the difference between "host died, ≤1 interval of state lost" and "data gone."

## invm-agent (in-guest) & templates

invm-agent is baked into the rootfs at template-build time, so **a rebuilt
template is what changes the agent a NEW sandbox is born with**. `deploy-hosts.sh`
ships the new invm-agent binary to the host's build dir; that only affects future
rootfs builds. Keep invm-agent wire-compatible across versions so old guests keep
talking to a new CP/host-agent.

**A running sandbox no longer has to be recreated to get a new agent.** The agent
supports live, in-place replacement over the existing vsock channel:

1. `write_file` the new binary to any writable temp path (never over the running
   binary — that is `ETXTBSY`).
2. `agent_upgrade` with the binary's SHA-256. The agent verifies the digest, that
   the file is ELF, and that `<path> --version` runs, `rename(2)`s it into place,
   then `execve`s itself.

Because it is `execve` and not a restart, the process keeps its PID, its children
and its open file descriptors. Two things follow that make this usable where a
restart is not:

- **It is safe when the agent is PID 1**, which is how basic rootfs images run it.
  Killing and restarting PID 1 panics the kernel; replacing its image does not.
- **Managed processes survive the handover**, including their output ring buffers
  and their offsets, so a customer's long-running server does not notice.

What it costs: **in-flight RPCs on other connections are lost** when their sockets
close with the exec. Don't upgrade a guest while an `exec` you care about is in
flight. Wire contract: `docs/internal/guest-proc-protocol.md`.

Admins can drive one sandbox through `GET /v1/sandboxes/:id/agent` and
`POST /v1/sandboxes/:id/agent/upgrade`. Still missing (see gap 5 below): a CLI,
fleet version inventory, batch rollout, and automated rollback/orchestration.

## Edge / preview URLs

`platinum-edge-proxy` is a separate process from host-agent (survives host-agent
restarts). Preview traffic transits the CP for the signed route hint, so on the
managed-PG + blue-green topology, **previews ride the CP LB** — they're as
available as the CP color cutover (i.e. covered by the LB retry/drain). If you
want previews to survive a *total* CP outage on multi-host, give the edge its own
read path to the managed PG (not the old CP-localhost fallback).

## Time-based expiry across a rollout — no action needed

Every user-facing TTL is **DB-backed and wall-clock-evaluated**, so it survives
restarts and cutovers with zero drift: Better-Auth sessions, sandbox
auto-stop/archive/delete, HMAC preview-token expiry, host bootstrap-token expiry,
command visibility timeouts, retention sweeps. Two caveats:
- **Billing uptime sampler** emits a fixed 60s fragment off an in-memory timer →
  up to ~60s under-count per running sandbox per CP restart (final fragment at
  delete is reconciled, so it's steady-state drift only). Fix: accrue
  elapsed-since-last-sample. Low sev; worth doing before high deploy cadence.
- **Snapshot signing key** must be a pinned `PT_SIG_PRIVATE_KEY` seed across all
  CP instances — otherwise a new instance can't verify snapshots signed by
  another. Verify this is set in the managed CP env (not ephemeral).

## Pre-flight checklist

- [ ] Migration is expand-only; reviewed SQL; applied to managed PG; blue verified still healthy.
- [ ] Green image version-stamped; `/health` + `/status.json` + version header gated.
- [ ] LB does connection draining + retry-on-refused.
- [ ] For new command `op`s: hosts rolled before/with CP.
- [ ] Canary pair green before and after (see OPS / `project_canary_pair`).
- [ ] Rollback target (blue / previous host-agent binary) is warm and reachable.

## Contingency matrix

| Failure during rollout | Detect | Action | Blast radius |
|---|---|---|---|
| Green CP unhealthy after deploy | health gate fails / `/status` red | Don't shift traffic; keep blue | none (blue still live) |
| Errors spike after traffic shift | error rate / canary red | LB back to blue (warm) | seconds of elevated errors |
| Migration breaks old CP | blue 500s | migration wasn't expand-only → fix forward fast; worst case down-migrate | **avoidable** — enforce expand-contract |
| host-agent roll fails on a host | host not back to `ready` | abort roll; investigate; VMs kept running | 1 host's exec/file briefly; VMs alive |
| Sandbox won't evacuate (volume) | migrate refuses | detach volume or schedule downtime | that sandbox |
| Host dies mid-maintenance | `lost` + grace | auto restore-from-S3 (needs backups) | ≤1 backup interval of state |
| Preview URLs blip on CP cutover | edge 502s | LB retry covers it | sub-second |

## What's managed vs ours

- **Managed (PG vendor):** DB HA, replicas, PITR, connection pooling, failover.
- **Ours:** CP images + LB config + blue-green orchestration, the host fleet,
  host-agent / invm-agent / edge-proxy, rootfs templates, S3 CAS + snapshots,
  per-sandbox backup policy.

## Gaps to close before this is fully turnkey

1. ~~**Versioned expand-contract migrations**~~ — **DONE.** `infra/migrate.sh`
   runs the versioned migrator (`apps/api/src/db/migrate.ts`) with baseline
   adoption; `push` is off the deploy path. Remaining: gate it as an explicit
   pre-deploy CI step against managed PG (vs. operator-run) once PG is managed.
2. ~~**WS/SSE drain**~~ — **mostly done.** Live WebSockets are now tracked and
   closed cleanly with `1012` on shutdown, so clients reconnect (to the warm new
   blue-green instance) instead of seeing an RST. Remaining (low value): true
   transparent session survival across a swap would need cross-instance handoff —
   deliberately not built (the reconnect is sub-second).
3. ~~**Health-gated, abort-on-failure rolling** in `deploy-hosts.sh`~~ — **DONE.**
   Post-restart gate (active + VM-count-not-collapsed + re-adoption logged) aborts
   the roll on any unhealthy host.
4. **Auto-evacuate** reconciler step keyed on `state='draining'` (+ capacity
   pre-check).
5. **invm-agent fleet-update** — **per-sandbox mechanism/API done; fleet tooling not.** The guest can be
   upgraded in place (`agent_upgrade`, `execve`, safe at PID 1, managed processes
   survive) and can report what it is running (`agent_info` → `agent_version` +
   `caps`), and admins have per-sandbox REST routes. Remaining: add a CLI,
   aggregate per-guest versions into a fleet inventory so old agents are
   findable, and orchestrate the roll (batch, verify `agent_info.image_sha256`
   matches the staged binary, abort on failure) the way `deploy-hosts.sh` already
   does for hosts.
   Until then, rolling recreate is still the only tooled path.
6. **Billing sampler** elapsed-accrual fix.
