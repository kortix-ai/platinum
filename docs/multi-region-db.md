# One database per region

**Status:** live for the us-east region on real clusters since 2026-09-17 (integration branch on the us-east CP). Production EU control planes are unchanged; the production database only gained four additive tables and a publication.

## Why

A control plane pays one network round trip per sequential statement, and a sandbox lifecycle is a chain of them (create ≈ 19 after the round-trip cuts, stop ≈ 14). From Orangeburg to the Frankfurt database that is 90 ms each: +1.4 s on create for a US user versus an EU user, and no amount of statement surgery gets it under about +0.6 s. The fix is that each region's control planes talk to a database in their own region for everything on the sandbox path.

Measured on the rig (regional database local, global database at Frankfurt distance): create 822 ms, stop 318 ms, start 306 ms, GET 21 ms, exec 17 ms — the same numbers as a single local database. A PlanetScale cluster in AWS us-east-1 is 10–12 ms from Orangeburg (measured), which puts a US create at about 1.05 s against about 1.1 s for EU today.

## The rule

Every table has exactly one writer side. `apps/api/src/db/ownership.ts` is the list; `ownership.test.ts` fails when a table is added without a decision.

| | written by | lives in | read by a regional CP |
|---|---|---|---|
| **GLOBAL** — accounts, keys, orgs, template catalogue, config, webhooks, audit, money | home-region CPs, or any CP through `dbGlobal` | the home database | a local **read-only copy**, kept current by Postgres logical replication, same table name |
| **REGIONAL** — hosts, commands, sandboxes, snapshots, metering | that region's CPs | that region's database | directly |

One writer per row is what makes this a plain replication setup and not a sync problem: there is nothing to merge.

## What a control plane sees

Two connection strings:

- `DATABASE_URL` — its own region's database. Every read, and every write to a regional table.
- `PT_DATABASE_URL_GLOBAL` — the home region's database. Writes to global tables only, through `dbGlobal` / `sqlGlobal` (`db/global.ts`, pool `PT_DB_POOL_GLOBAL_MAX`, default 4). Unset → same handle as `db`; every deployment today.

`PT_HOME_REGION` (default `eu-west`): only home-region CPs can hold the `global` leader lease and run the global workers (billing sampler, Stripe, invoices, webhook retry, CAS GC, usage export). A regional CP logs once that the scope is not eligible and runs regional work only.

Reads never change. Writes to global tables are the whole job:

- `db/ownership.lint.test.ts` fails on any `db.insert|update|delete(<globalTable>)` in source that is not `dbGlobal`, minus a shrinking allowlist (the billing settlement paths that mix regional and global writes in one transaction — see *Open*).
- Better Auth's drizzle adapter takes one handle for reads and writes, so it is given `routeGlobalWrites(db, dbGlobal)` (`db/globalWrites.ts`): reads on `db`, writes to global tables through `dbGlobal`. Without it every sign-in, sign-up, org change and the day-old session refresh inside `getSession` failed 42501 on us-east.
- A regional row and its global credential (host delete, cache-node disable/delete/register) write the credential through `inGlobalHalf(tx, fn)` (`db/global.ts`): the caller's own transaction in one database; on a regional control plane its own `dbGlobal` transaction, committed before the regional one, so a partial failure leaves a revoked key on a live row (retryable), never a live key on a deleted row.
- On a regional database the global copies carry REVOKEd write grants for the application role (`bun scripts/regional-grants.ts revoke <role> | psql <regional>`), so a misrouted write fails loudly instead of forking the data. The application role must not be the table owner or a superuser for this to bite (on the rig: `platinum_app`, not `platinum_admin`).

## Replication

Home database: `CREATE PUBLICATION pt_global FOR TABLE <global tables>` (list from `scripts/regional-grants.ts`), replica identity FULL on tables without a primary key. Regional database: `CREATE SUBSCRIPTION pt_regional_<region> ... PUBLICATION pt_global`. The subscription applies as its owner, not the application role, so the REVOKEs do not affect it. Requires `wal_level = logical` on the publisher.

**Adding a global table later** is an operator step, and its order matters:

1. The table exists on every regional database (its migration has run there).
2. On the home database: `ALTER PUBLICATION pt_global ADD TABLE <table>`.
3. On each regional database: `ALTER SUBSCRIPTION <subscription> REFRESH PUBLICATION` (copies the existing rows, then streams), then re-run `scripts/regional-grants.ts revoke <app-role>` so the copy is read-only.

Doing step 2 before step 1 stops that region's whole subscription, `api_keys` included, with `logical replication target relation "public.<table>" does not exist` until the table appears (reproduced on Postgres 16). Step 3 is needed because a refresh is what adds the table to the subscription.

`webhook_create_receipts` (KRTX-4610) is global too. Its create and replay paths
always use `dbGlobal` directly, including reads; they do not depend on publication
freshness. The additive migration must exist before canary enablement. If adding
the table to replication, use the three steps above, never publish before regional
migrations. The receipt contains public response fields and an object id, no
second copy of the signing secret. Disable `flags.webhook_create_idempotency` and
unset the per-org `webhookCreateIdempotency` grant before rolling back its code;
leave the additive table in place. A matching retry whose webhook was deleted
returns 409 rather than recreating the subscription; its key becomes reusable at
24 hours even if the bounded hourly sweep has not run.

`auth_invalidations` (credential-cache invalidations, `apps/api/src/authInvalidation.ts`) is such a table. Until it is published, a regional control plane learns of a key revoked or a member removed in another region only through the 30 s auth-cache TTL, and logs the `auth.invalidation.unreplicated` capability loss at startup. Once it is published, the revoke and its invalidation row apply in one replica transaction, and the regional cache drops the credential within about one poll (1 s) of the replica applying the revoke.

`app_pull_requests` (the pull requests an organization's app previews are made for, `apps/api/src/apps/schema.ts`) is global and needs no publishing: like `webhook_create_receipts` it is read and written through `dbGlobal` only, here by the home region alone. A preview is a row in `apps`, made in one transaction with its row in this table. `app_log_targets` (where an organization wants the log lines of its apps sent) is the same: every region reads it through `dbGlobal`.

PlanetScale Postgres documents publications and replication slots (outbound). It does not document acting as a subscriber. Until that is confirmed with them, the regional database must be one that can run `CREATE SUBSCRIPTION` (RDS/Aurora, Neon, Crunchy, self-managed). Fallback if a subscriber is impossible: read global tables through `dbGlobal` with the existing caches (auth, templates, config, webhooks), at one home round trip per cache miss.

## Failure behaviour

- **Home database unreachable:** regional CPs keep serving the sandbox path in full. Reads of accounts and keys come from the local copy; global writes are audit (buffered), webhook deliveries (retried), key last-used (fire-and-forget) — nothing on the critical path awaits the home database. Replication resumes and catches up when the home database is back; slot retention bounds how long.
- **Regional database unreachable:** that region is down, others are unaffected.
- **A CP crashes:** nothing lives in process; the two databases hold every committed fact.

## What is centralized, and what is asked for

A customer and an operator both expect one place to look. Three different things sit behind that expectation, and they do not need the same answer.

**Money is already one place.** `credit_accounts`, `billing_invoices`, `billing_orders`, `billing_payment_methods`, spend limits and the ledger are global tables. Regional metering never touches them directly: it writes `billing_settlement_outbox` in its own transaction and the shipper applies each row in the global database exactly once (`billing_settlement_claims`). An org's balance and its period usage are one number wherever the compute burned. Account work — top-ups, invoices, spend-limit sweeps, order expiry — runs under the home region's leader only.

**Identity and configuration are already one place.** Organisations, users, API keys, the template catalogue, org secrets, webhooks and `app_config` are global; every region reads them from a local replica and writes them through `dbGlobal`.

**The index is not, and that is deliberate.** `sandboxes`, `hosts`, `host_commands` and the metering rows are regional, because that is what keeps a create at 0.9 s instead of 4 s. So:

| the question | how it is answered |
|---|---|
| "act on this sandbox" | one endpoint. `/v1/sandboxes/:id/*` is forwarded server-side to the owning region with the caller's own credential (`crossRegionProxy.ts`). The owner is found by a caller-authenticated discovery, and its LOCATION is remembered for 30 s, so later calls cost one trip instead of two; every remembered delivery is still re-authenticated by the owner, and a 401/403/404 falls back to the caller's own discovery. Clients that care about latency use the sandbox's `api_url` and skip the hop entirely. WebSocket upgrades are not tunnelled and fail with a clear cross-region error. |
| "list everything" | `?regions=all` fans out to the other regions in parallel and merges, newest first (`regionFanout.ts`). Opt-in, so the default shape stays the SDK contract. |
| "which regions answered" | always reported. A region that times out or errors is named in `regions.unavailable`; a fleet view that silently drops a region looks exactly like a region with nothing in it. |
| "how much capacity" | per region by nature — hosts are physical. `?regions=all` on the admin host list merges them. |

Fan-out costs one extra round trip (~90 ms EU↔US), bounded by `PT_FANOUT_TIMEOUT_MS`. It needs each region's API origin to be resolvable: the regions map (`placement.regions`) either carries `api_origin` per region or the origin is derived as `<region>.<PT_API_HOST>`, which is why the home region — served from the apex — must name its origin explicitly.

If regions ever outnumber what a fan-out should ask on a page render, the next step is a small global projection of the index (id, org, region, state, timestamps) fed by the same outbox pattern as audit and settlement — lists and counts from one table, detail and actions still from the owning region. It is not needed at two regions and it buys eventual consistency it would then have to reconcile.

## Watching it

Two things can fall behind without any request failing: the subscription (stale keys, tiers, templates) and the settlement shipper (unbilled usage). Both are on the admin-only `/metrics` of every control plane (`regionHealth.ts`):

| gauge | meaning | alert on |
|---|---|---|
| `platinum_region_info{region,home_region,home,global_db}` | which region this CP serves; `home=1` owns the global database; `global_db=separate` settles through the outbox | — |
| `platinum_global_replication_lag_bytes` | Publisher WAL bytes beyond the matched subscription slot's `confirmed_flush_lsn`; `-1` = unknown (including an unreachable publisher) | unknown or growing for minutes |
| `platinum_global_replication_heard_age_s` | seconds since the subscriber last heard from the publisher (keepalives included) | > 60 |
| `platinum_global_replication_worker_up` | 1 = apply worker PID present; does **not** prove apply progress | 0 |
| `platinum_global_replication_healthy` | 1 = one enabled `pt_global` subscription, known transport/confirmed positions, active worker/slot, ready tables, no new errors, and no observed progress/keepalive stall of 60 s; unknown is 0 | 0 for 1 minute |
| `platinum_global_replication_position_known` | 1 = subscriber transport and publisher confirmed-flush positions available | 0 |
| `platinum_global_replication_progress_age_s` | Observed seconds without confirmed-flush advancement while behind; 0 when caught up, -1 unknown; resets on CP restart/subscription replacement | >= 60 |
| `platinum_global_replication_apply_errors_total`, `platinum_global_replication_sync_errors_total` | PostgreSQL cumulative error counters, omitted if unreadable; historical errors stay visible after repair | `increase(...[5m]) > 0` |
| `platinum_global_replication_subscription_count`, `platinum_global_replication_slot_active`, `platinum_global_replication_tables_not_ready` | Expected 1 subscription, 1 active publisher slot and 0 unready tables; unknown counts are -1 | differs from expected |
| `platinum_settlement_outbox_pending` | settlement rows written here and not yet applied globally | steady growth |
| `platinum_settlement_outbox_oldest_pending_age_s` | age of the oldest unshipped row | > 600 |
| `platinum_settlement_outbox_failing` | unshipped rows that have failed at least once; the shipper stops at the first failure, so one blocks everything behind it | > 0 for more than a few minutes |

The replication gauges appear only where `PT_DATABASE_URL_GLOBAL` names a different database; the outbox gauges appear everywhere (at home they read the local table, which stays empty because home writes settle directly).

The collector uses the subscription's actual `subslotname` on the configured
home database, restricted to logical `pgoutput` slots in that database. Transport
`latest_end_lsn`/keepalives are not applied progress. A restarting worker can have
a PID and a fresh timestamp while the confirmed position is stuck. Ambiguous
subscriptions, missing/null positions and catalogue permission failures report
unhealthy instead of zero lag. Both catalogue reads are capped at 2 seconds;
concurrent scrapes share a read, cached for at most 5 seconds. Error increases
mark that observation unhealthy; alert on the counters' increase over time too.
An idle, caught-up stream is healthy even when its LSN does not change. The
60-second progress window is a process-local observation, not a durable age of
the last replicated application transaction.

Regression proof: `bun test src/replicationHealth.test.ts` in `apps/api` covers
null positions, stagnant confirmation with fresh transport, error increases,
idle streams and bounded failure. `verify/replication-health-e2e.ts` creates a
real apply-error restart loop, waits for a 60-second stall and proves recovery
without resetting error history. Run it on Development with the provisioning
wrapper `bash verify/replication-health-e2e.sh <bundled-js-path>` as root and
`PT_API_URL=https://api-dev.platinum.dev`. The wrapper verifies the serving CP's
Development identity, creates two disposable high-port PostgreSQL clusters,
installs a five-minute stop timer and removes both clusters on exit. It does not
use the serving application's database.

### Replication is down

Nothing scrapes `/metrics`, so the gauges above page nobody by themselves. On
2026-12-10 the home primary restarted at 15:05:55 (a resize) and came back
without the logical slot `pt_us_east`. `platinum_global_replication_healthy`
read 0 from then on, and nobody was paged for 12 hours. Meanwhile us-east's
apply worker restarted every few seconds, and each start stamped fresh
`last_msg_receipt_time` and `latest_end_time` values. Release 3's browser
templates never reached the region, so us-east creates that needed them got
503.

alert-cron now checks both ends on every regional tick
(`apps/api/src/replicationAlert.ts`, alert key `global_replication_down`; see also "Surviving a failover" below):

- the regional database has exactly one enabled `pt_global` subscription;
- its slot exists in the home database's `pg_replication_slots` and is active;
- while WAL is waiting past the slot, its `confirmed_flush_lsn` moves. This
  catches an apply worker that crashes on every start while the slot is intact.
  In that case `active` flips with each restart, but the position never
  advances.

Three minutes down (the second bad tick, at the earliest) sends a warning, and
nine minutes page. The state is time-based and stored in `region_state`
(`alert.replication_down`), so the windows hold however many control planes run
the cron. Each outage is a new episode with a higher alert count, so a second
outage pages again even inside the re-notify hour. The home region and
single-region lanes have no subscriber, so they are not checked.

What users saw on 2026-12-10: every Kortix Dev sandbox create in us-east
answered 404 from 16:00 until the repair at 10:2x the next day (about 110
creates, 0 before or after). Kortix showed its catch-all "The sandbox provider
could not start this session". The row the region was missing is not on
record: none of those creates was audited as `sandbox.create.template_not_found`,
and the 404s carry no body in the log. Look for `[req] POST /v1/sandboxes 404`
per hour on the regional control plane, not only 401s.

When it fires:

1. On the regional database, read `SELECT s.subname, s.subenabled, s.subslotname, w.pid, w.received_lsn FROM pg_subscription s LEFT JOIN pg_stat_subscription w ON w.subid = s.oid`.
2. On the home database, read `SELECT slot_name, active, failover FROM pg_replication_slots`.
3. If the slot exists but does not advance, it is an apply error: read the
   regional Postgres log. Do not rebuild.
4. If the slot is missing, rebuild with
   `infra/scripts/global-replication-repair.sh` on the regional control plane
   as root. Without `--yes` it only runs the preflight; `--yes` repairs. It
   detaches the subscription, creates the slot (a failover slot) with an
   exported snapshot, and reloads every published table at that snapshot, each
   in one regional transaction, so readers keep the old rows until it commits.
   Then it recreates the subscription on the new slot with `copy_data = false`
   and `failover = true`. A recreated slot alone streams only new changes, which
   is why it reloads instead. On 2026-12-11 it took 438 s for 4.66 GB with no
   read outage. `infra/scripts/global-replication-repair.selftest.sh` runs it
   end to end against a throwaway Postgres 18. It covers a table that does not
   match, an abort after the detach followed by a rerun, and inserts, updates
   and deletes made while the slot was gone. If an abort happens after the
   detach, the subscription's conninfo stays in `/var/tmp/pt_repl_repair/subconn`
   (mode 0600) for the rerun. The script removes it once the subscription exists
   again.

### Surviving a failover

A resize or upgrade of the home database is a failover: PlanetScale starts a
new primary. A logical slot survives it only when all three hold
([PlanetScale, logical replication](https://planetscale.com/docs/postgres/integrations/logical-cdc)):

- the slot has `failover = true` (Postgres 17+). `pt_us_east` was set that way
  on 2026-12-11 with `ALTER SUBSCRIPTION pt_us_east DISABLE; ALTER SUBSCRIPTION pt_us_east SET (failover = true); ALTER SUBSCRIPTION pt_us_east ENABLE`
  as the subscription's owner (`PT_MIGRATE_DATABASE_URL`). Replication paused
  for about one second;
- the home cluster's parameter `sync_replication_slots` is `on`, so the
  standbys keep a synced copy of the slot;
- the home cluster's parameter `hot_standby_feedback` is `on`.

The two parameters are set in the PlanetScale console (home cluster,
Parameters). No credential on our machines can change them. Each regional
alert-cron tick checks all three, and the warning
`global_replication_failover_unprotected` names whichever is missing. On
Postgres 16 there is neither the column nor the setting, so nothing is
reported there. After the parameters change, confirm that a standby holds the
slot with `synced = true`.

**It happened again on 2027-01-01.** The PS-80 → PS-160 resize started a new
primary at 20:47:27Z and `pt_us_east` was gone: the slot read `failover = false`
before the click (the 2026-12-11 setting had not survived the slot's
re-creation), and both parameters were still `off`. us-east's global tables
stood still until `global-replication-repair.sh --yes` rebuilt it (43 tables in
554 s, 20:57–21:07Z, no read outage, no 5xx on either API). The new slot is a
failover slot again, but with both parameters still `off` the standbys hold no
synced copy (`synced = false`), so the next failover drops it too.

**Before any resize, upgrade or parameter change that restarts the home
database** (read-only, a minute):

1. `SELECT slot_name, active, failover, synced FROM pg_replication_slots WHERE slot_type = 'logical'` on the home database.
2. `SELECT name, setting FROM pg_settings WHERE name IN ('sync_replication_slots', 'hot_standby_feedback')`.
3. If the slot is not `failover = true` with a standby copy `synced = true`, or
   either parameter is `off`: expect the slot to be lost. Watch for the new
   primary (`pg_postmaster_start_time()`), then run
   `sudo bash infra/scripts/global-replication-repair.sh` on us-cp (preflight
   refuses while the slot exists) and `--yes` once it is gone.

Not covered: Postgres also recommends `synchronized_standby_slots` on the
primary, so that a subscriber never applies a change the promoted standby has
not received yet. PlanetScale does not list it, and neither the alert nor this
runbook checks it. Without it, a failover can leave us-east holding a few
changes that the new primary lost. Those rows are corrected the next time they
change, or by the repair above.

The catalogue is global, so anything that walks it and hands hosts work must apply the residency rule the create path applies (`templateResidency.residencySql`): the prewarm pass and the on-demand materializer did not, and the US host was ordered to materialize Frankfurt-only templates every ~11 s (322 failures in the 30 min before the fix, 0 after). The seed baker checks `residencyFor` before baking.

## Scale

- Regions add a database and a subscription each; the home database publishes once, N subscribers. Watch `pg_replication_slots` retention on the publisher: a region that falls behind holds WAL.
- Per region, CP count × pool size is the regional database's connection budget, same arithmetic as today (`db/client.ts`).
- Global write volume from all regions is small and off the critical path: audit rows, deliveries, ledger entries.
- Cross-region reads: `GET /sandboxes` lists the region behind the regional API the SDK already pins (`api_url` on create). A request for a sandbox that lives elsewhere is proxied to its region (`crossRegionProxy.ts`).

## Open

1. **Billing.** Done for all three writers. The flush (`billingFinalize`), the uptime sampler (`billing.ts`) and the request meter (`requestMeter.ts`) record what they owe as targeted rows in `billing_settlement_outbox` (period_org accrual, period_user accrual, debit) inside their regional transaction, and `billingSettlementShip` applies them in the global database exactly once (`billing_settlement_claims`). Writers that own their transaction ship right after commit, in order, stopping at the first failure so one settlement's rows land or wait together; the region-leader shipper loop retries the rest with backoff; a replayed receipt ships what its interrupted attempt owed. The sampler, status sampler, CAS GC and usage export run under the region leader, one per region; only the webhook retry loop stays global. The sampler's rotation cursor moved from `app_config` to the regional `region_state`. Debit keys are byte-identical to the pre-outbox ledger keys, so intervals in flight at deploy dedup. Contract change, documented in `requestSettlement.int.test.ts`: a global-side failure no longer rolls back the regional receipt; the money is held in the outbox and applied once when it can be. A regional writer must not row-lock a global table either: the copy grants no UPDATE, and Postgres needs UPDATE for every row lock (`FOR UPDATE` down to `FOR KEY SHARE`). The request meter's organization check locks `bauth_organization` only where it is writable and reads it plainly on a regional control plane; with the lock, every US settlement failed 42501 (us-east, 2026-10-02).
2. **Template builds** are regional operations on a global row (`templates.state/host_id/build_logs`). Every write in `api/templates.ts`, the build ratification in `api/hosts.ts` and the seed baker's capture climb-down now go through `dbGlobal`, so a regional control plane can register and build templates (before this, `POST /v1/templates` on us-east answered `permission denied for table templates`). Two things still point at the clean end state — a regional `template_builds` table with `templates` holding only the catalogue:
   - `templates.host_id` has a foreign key to `hosts(id)`, a **regional** table. A host-pinned template therefore cannot be written to the global catalogue from a regional control plane: the referenced host does not exist there. Unpinned templates (everything that goes through CAS and `template_regions`) are unaffected.
   - The rest of the build state (`state`, `build_logs`, `build_phase`) is regional work recorded on a global row, so it costs a cross-region write per transition.
3. **Subscriber choice** for the US database (above).
4. The rig's app role and grants live only on us-cp; production roles need the same split (owner ≠ application role).

## As deployed (2026-09-17)

- **US database:** PlanetScale `prod-us-east`, AWS us-east-1 (the `us-east-2.pg.psdb.cloud` hostname is a gateway name), PS-20 HA, 100 direct connections. Roles: `platinum_admin_us` (postgres + pg_create_subscription: migrations, subscription) and `platinum_app_us` (pg_read_all_data plus per-table INSERT/UPDATE/DELETE on regional tables; global copies revoked via `scripts/regional-grants.ts`). Both lanes applied: drizzle through `src/db/migrate.ts` and `migrations/*.sql` with `PGSSLMODE=require`. Skipping the second lane leaves the schema drifted from prod's and blocks the initial copy (webhooks.secret NOT NULL).
- **Home database:** production `prod` in Frankfurt. `CREATE PUBLICATION pt_global` for the global tables that exist there (41). Roles `platinum_repl` (postgres + REPLICATION, the publisher side) and `platinum_global_writer` (pg_read_all_data + pg_write_all_data, the US CP's `PT_DATABASE_URL_GLOBAL`). Migrations 0101–0104 applied (additive tables only); 0101 had to be re-stamped above the ledger head because prod had taken a later migration first.
- **Replication:** `CREATE SUBSCRIPTION pt_us_east ... WITH (copy_data = true)` on the US database as `platinum_admin_us`; initial copy of 40 tables took about two minutes; lag holds at 0 s; the slot on prod retains bytes, not megabytes. A PlanetScale cluster can subscribe (role membership in `pg_create_subscription` is all it needs) and publish (a role with REPLICATION, granted through their `postgres` role).
- **CP environment** (`/etc/platinum/node.env`): `DATABASE_URL` = app role with `?sslmode=verify-full` and no `sslrootcert` parameter (postgres.js forwards unknown parameters to the server), `PT_DATABASE_URL_GLOBAL` = writer role, `PT_DB_POOL_MIN=4`, `PT_HOME_REGION=eu-west`, `PT_S3_PEER_*` = the home bucket for template replication. The edge on the host uses the app role too.
- **Host re-home:** a host whose key was minted in another database re-registers with a fresh `htok_` from `POST /v1/admin/hosts/bootstrap-tokens` placed in `ADMIN_TOKEN` of `/etc/platinum/host.env`; the new key is written through `dbGlobal` and replicates back for host auth.
- **Templates:** the catalogue is global; residency rows (`template_regions`) are regional; chunks fan out as `<prefix>/chunks/<sha[0:2]>/<sha>`; a control plane's own region falls back to `PT_S3_BUCKET`, the home region to `PT_S3_PEER_BUCKET`. The warm-pool baker bakes only resident templates — before that gate it cordoned the only US host through the boot-health guard.

## Measured, real clusters, US vs production EU

US = us-east (OGB1) on its own PlanetScale us-east-1 cluster with Frankfurt as the global database; EU = production, unchanged code. Milliseconds, medians.

| route | US, p50 of 5 | EU production | note |
|---|---|---|---|
| create → running | **865** | 1586 | ~250 ms control plane, ~620 ms host + guest |
| start → running | **502** | 1586 | was 1003 before the resume fix |
| stop → stopped | **450** | 1097 | |
| fork → running | **403** | 870 | |
| delete | **230** | 559 | the audit row no longer crosses the Atlantic |
| GET /sandboxes/:id | **55** | 179 | |
| exec (warm) | **16** | 34 | |
| expose | **163** | 178 | |

Where a create's time goes now (host agent, us-east): materialize 11 ms, clone rootfs 30-41 ms, TAP 21 ms, start VM 98 ms, guest ready **551 ms**, control plane ~250 ms.

Three things bought this, and **all three apply to EU unchanged**:

1. **Fewer database round trips** per route (#1110-#1113, #1120, #1040) — what makes a regional database worth having.
2. **The guest kernel is staged decompressed** (#1138). Cloud Hypervisor was handed a bzImage, so every microVM decompressed 15 MB into 66 MB on its single vCPU at every boot: 720 ms to guest-ready, against 552 ms for the byte-identical kernel pre-decompressed. `infra/deploy-hosts.sh` converts a host's staged kernel on roll and keeps the bzImage for rollback.
3. **A resume no longer waits for a best-effort keepalive** (#1139). The net-keepalive launcher ran `sleep 0.5` inside the guest so the host could see it had started; the host resume phase read 627 ms while the guest answered vsock in 40 ms.
4. **A cloned rootfs is grown without a precautionary fsck** (#1141). `resize2fs` refuses a filesystem that needs checking, so the check runs only when it asks: 41 ms off every create that grows.

Kernel choices measured on the US node (5 boots each, guest-ready p50), for the record:

| guest kernel | p50 | notes |
|---|---|---|
| Ubuntu 6.8.0-88 bzImage | 720 ms | what the fleet ran |
| Ubuntu 6.8.0-88 ELF (shipped) | 552 ms | identical kernel, modules intact |
| cloud-hypervisor 6.16.9 minimal ELF | 306 ms | no loadable modules — viable per template (`templates.kernel_path`), not for GPU templates |
| `mitigations=off` on 6.8.0-88 | 682 ms | a guest-side security trade, not taken |
| `i8042.*` / `8250.nr_uarts=1` | 1311 ms | worse, do not use |
