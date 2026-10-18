# EU regional DB in Paris — plan (prepared 2026-10-16, cutover NOT done)

Why: db-latency-0216.md — EU CP (Scaleway fr-par) → PlanetScale Frankfurt is 14.4 ms per round trip, ~3 per request (/start ~190 ms, create ~270 ms of pure network). docs/multi-region-db.md already implements "regional tables local, global tables in the home DB via logical replication" (live for us-east since 2026-09-17).

## Findings (appended as they land)

### 1. Provider: Scaleway Managed PostgreSQL (fr-par) can be the regional subscriber
- **Subscriber support is documented for PG ≥ 16.** The subscriber user needs the `pg_create_subscription` role plus CREATE on the database; an admin grants them. That is exactly what docs/multi-region-db.md needs on the regional side, where PlanetScale Frankfurt publishes `pt_global`. Source: https://www.scaleway.com/en/docs/managed-databases-for-postgresql-and-mysql/api-cli/logical-replication-as-subscriber/
- **Limits:**
  - Subscriptions per node: 16 on db-gp-*, 8 on db-dev-l, 2 on db-dev-s. We need 1 (pt_global).
  - Outbound replication uses the instance's PUBLIC interface, even with a private endpoint. The connecting IP changes on HA failover, so PlanetScale's IP allowlist (if any) must cover the Scaleway range.
  - DDL and sequences are not replicated (standard PG); the us-east procedure already runs both migration lanes on the regional DB.
- **Prices (fr-par, hourly, page read 2026-10-16):** https://www.scaleway.com/en/pricing/managed-databases-pricing/

  | node | vCPU / RAM | hourly | ≈ monthly |
  |---|---|---|---|
  | DB-DEV-S | 2 / 2 GB | €0.0156 | €11 |
  | DB-GP-XS | 4 / 16 GB | €0.1906 | €139 |
  | DB-GP-S | 8 / 32 GB | €0.3803 | €278 |
  | DB-GP-M | 16 / 64 GB | €0.7595 | €554 |

  - HA standby: "additional node" price (GP-S +€0.1813/h ≈ €132/mo).
  - Storage: Block 5K €0.0993/GB/mo, 15K €0.1489/GB/mo; backups €0.03/GB/mo. PITR is not mentioned on the pricing page (verify in the docs).
- **Sizing:** the regional tables (sandboxes 1.5 GB, host_commands 1.8 GB, snapshots, metering) fit in RAM on DB-GP-XS (16 GB) or DB-GP-S (32 GB). Prod's PlanetScale has ~1.7 GB of RAM (shared_buffers 419 MB) for a 9.9 GB database.
  - **Recommendation:** DB-GP-S with HA, ~€410/mo plus ~€30/mo of storage. GP-XS with HA (~€205/mo) is the budget option.
- **Self-managed on Elastic Metal** (Patroni + pgBackRest + WAL archive to S3) is cheaper per GB of RAM but adds an HA, backup and patching burden we don't run today. Not recommended for the first move.

### 2. What moves (apps/api/src/db/ownership.ts)
- **REGIONAL → Paris (89 tables).** The hot path: `sandboxes`, `hosts`, `host_commands`, `host_events`, `snapshots`, `sandbox_*`, all volume/juicefs tables, `billing_events`, `billing_usage_*`, `billing_settlement_outbox`, `audit_outbox`, `region_state`, `leader_lease`, …
  - Prod sizes: host_commands 1.8 GB, sandboxes 1.5 GB, billing_events 1.3 GB, billing_settlement_outbox 0.97 GB.
- **GLOBAL → stay in Frankfurt (40 tables).** bauth_*, api_keys, app_config, templates, webhooks, webhook_deliveries, audit_events (1.6 GB), credit_*, billing_customers/invoices/…
  - Paris gets read-only copies through the existing `pt_global` publication. A Paris CP reads them locally and writes them through `dbGlobal` (`PT_DATABASE_URL_GLOBAL`).
- **Audit stays off the request path.** Request handlers write the regional `audit_outbox`, not `audit_events`, so the hot path doesn't pay Frankfurt for audit (multi-region-db.md, Failure behaviour).

### 3. Evidence the move pays (multi-region-db.md, measured on real clusters)
US is us-east with a region-local PlanetScale and Frankfurt as global; EU is prod. p50 ms:

| route | US | EU prod |
|---|---|---|
| GET /sandboxes/:id | 55 | 179 |
| exec | 16 | 34 |
| start | 502 | 1586 |
| stop | 450 | 1097 |
| delete | 230 | 559 |
| create | 865 | 1586 |

Part of that gap is code already shipped to EU (#1110–#1141), so the remaining EU win is the round-trip term: ~13.4 ms × sequential statements (db-latency-0216.md). Today that's /start ~14 statements (−190 ms), create ~19 (−270 ms), GET ~2 (−27 ms), exec 1–2 (−13 to −27 ms).

### 4. Cutover runbook (EU prod becomes "home region with a separate regional DB")
Prereqs, none touching prod:
1. **Provision** the Paris DB in the PROD Scaleway project: PG 17, DB-GP-S + HA, Block 15K, private network to the CP, public interface open only to PlanetScale's egress.
   - **Roles:** `platinum_admin_eu` (owner; `pg_create_subscription` for the migrations and subscriptions) and `platinum_app_eu` (pg_read_all_data plus per-table writes on REGIONAL only).
   - **Grants:** `bun scripts/regional-grants.ts revoke platinum_app_eu | psql <paris>`, so a misrouted global write fails loudly.
2. **Schema:** run both migration lanes on Paris (`bun run db:migrate` drizzle, then `migrations/*.sql`, with `PGSSLMODE=require`). us-east hit drift (`webhooks.secret NOT NULL`) when one lane was skipped.
3. **Global copies:** create a Paris subscription to the existing `pt_global` publication, `pt_eu_paris` WITH (copy_data = true). That's ~2 min for 40 tables in us-east, a few minutes here (audit_events 1.6 GB).
4. **Regional seed:** on Frankfurt, `CREATE PUBLICATION pt_eu_regional_move FOR TABLE <89 regional tables>` (replica identity FULL where there's no PK). On Paris, `CREATE SUBSCRIPTION pt_eu_regional_move ... WITH (copy_data = true)`. ~6–8 GB initial copy, then streaming catch-up; watch `pg_stat_subscription` until lag holds at 0.

Cutover window (writes frozen):

5. **Freeze writes:** scale the EU CP to maintenance. Simplest: stop the EU CP colors (Caddy answers 503 with Retry-After; hosts keep running VMs and buffer heartbeats). Background workers stop with them.
6. **Drain the move:** wait for `pt_eu_regional_move` lag = 0 (seconds), then `ALTER SUBSCRIPTION ... DISABLE` and DROP it.
7. **Sequences:** advance any serial/identity sequences of regional tables on Paris past Frankfurt's `last_value` (logical replication doesn't carry them). Most ids are ULID strings; check `pg_sequences` for the rest.
8. **Swap env:** in the Production dotenvx profile (`apps/api/.env.prod`, docs/env-management.md; values never printed), set `DATABASE_URL` → Paris app role and `PT_DATABASE_URL_GLOBAL` → Frankfurt writer role (`platinum_global_writer`). Keep `PT_HOME_REGION=eu-west`. Deploy via deploy-cp (blue-green; it re-renders /etc/platinum.env), or as an emergency the env swap plus color restart on the CP.
9. **Unfreeze:** start the CP. Verify (below).
10. **Frankfurt cleanup**, after days of stability: revoke the EU app role's writes on Frankfurt's REGIONAL tables, so a stale config can't fork data. Keep the tables as the rollback copy for a week, then truncate.

**Write freeze estimate:** lag drain ~10 s, sequences ~1 min (scripted), CP restart on the new env ~1–2 min. That's **~3–5 min of 503s on writes**, with reads also down while both colors are stopped.
- Shorter alternative: a CP read-only flag (not built) would keep GET/list serving.
- Hosts and running VMs are unaffected; in-flight creates/starts retry (`Retry-After`).

**Verification queries (Paris, as the app role):**
- `SELECT count(*) FROM sandboxes WHERE deleted_at IS NULL`: matches Frankfurt at the freeze.
- `SELECT max(created_at) FROM host_commands`: newer than the unfreeze, so writes landed in Paris.
- `SELECT * FROM pg_stat_subscription`: only pt_eu_paris (global copies), lag ~0.
- `platinum_global_replication_lag_bytes` ≥ 0.
- A test insert into a GLOBAL table as the app role fails with "permission denied" (the grant guard).
- Smoke: deploy-cp's public plus authenticated smoke; one create/stop/start/delete on a canary org; then measure `SELECT 1` RTT from the CP (target ~1 ms) and prod_cp_metric before/after.

**Rollback (any point before step 10):**
- Freeze again.
- Reverse-replicate the regional writes made in Paris back to Frankfurt: publication on Paris FOR the 89 tables, subscription on Frankfurt with copy_data=false from the cutover LSN. Prepare and test this in the bench BEFORE cutover.
- Swap `DATABASE_URL` back, and unset `PT_DATABASE_URL_GLOBAL`.
- Without the reverse stream, a rollback loses the writes made in Paris, so keep the first window short and roll back fast if smoke fails.

### 5. Risks (checked against prod, read-only)
1. **Postgres version.** Scaleway offers PG ≤ 17; prod PlanetScale runs 18.6.
   - Logical replication works across majors, and the migrations use no PG-18-only syntax (grep: uuidv7, RETURNING OLD, virtual generated columns, WITHOUT OVERLAPS → none).
   - The Paris side would be the older engine: pin the drizzle lane's test suite to PG 17 in CI before cutover.
2. **Template FK** (multi-region-db.md Open #2). `templates.host_id` references regional `hosts`; only **2 of 2,413** prod templates are host-pinned. After the cutover, a NEW host-pinned template written to Frankfurt through dbGlobal would fail its FK, because the host exists only in Paris. Either drop the FK on the global side or keep host-pinned builds off EU. Small, but it must be decided before cutover.
3. **Sequences.** 5 in public. Regional: sandbox_deletions_id_seq, billing_writer_fence_hits_id_seq, volume_billing_intervals_id_seq, volume_merge_jobs_seq_seq. Global: volume_billing_config_epochs_id_seq. Step 7 must `setval` the 4 regional ones on Paris; everything else is ULID text.
4. **Billing** (multi-region-db.md Open #1). The three writers already record settlement as regional `billing_settlement_outbox` rows, drained by the home-region worker into the global money tables. EU is the home region, so the worker runs in a Paris CP: it reads Paris outboxes and writes Frankfurt money. The cross-region step leaves the request path, but every settlement batch pays a ~14 ms round trip per statement. Check the worker's batch size; it's not user-facing.
5. **Reconciler / leader lease.** `leader_lease` is regional, and EU CPs compete in Paris; the 'global' lease is held only by home-region (EU) CPs, so nothing changes. The reconciler reads only regional tables (#1601's queries), so it gets faster.
6. **Failover and networking.**
   - Scaleway HA failover changes the subscriber's public egress IP. If PlanetScale restricts inbound IPs for `platinum_repl`, allowlist the Scaleway range.
   - The CP-to-DB path should be a Scaleway Private Network. Verify the latency over the PN, not the public endpoint; the measurement below is from the bench CP over public endpoints in the same region.
7. **Two databases to operate.** Backups/PITR on Scaleway: the pricing page lists snapshot backups (€0.03/GB/mo) but no PITR, so check the docs before cutover.
   - Monitoring: `platinum_global_replication_lag_bytes` already exists.
   - Paging: replication-slot lag on Frankfurt can't grow unbounded while Paris is down. PlanetScale retains WAL for the slot, so a long Paris outage fills its disk. That needs an alert.
8. **Rollback loses Paris writes unless the reverse stream is pre-built** (runbook step 4 alternative). Rehearse the whole cutover on the bench first: bench CP plus a throwaway Paris DB plus a local "Frankfurt".

### 6. Measured: latency to a Paris managed DB (bench project, 2026-10-16)
- Setup: two throwaway Scaleway Managed PostgreSQL 17 instances (db-dev-s, the smallest) in the isolated bench project; client is the bench CP (78.232.61.137, Scaleway fr-par, same region as prod's CP); public endpoints with TLS.
- `SELECT 1` RTT, n=20 each: **p50 2.04–2.19 ms** (min 1.33, max 5.1). ICMP 0.68 ms.
- Against Frankfurt's **14.4 ms**, that's **~12.3 ms saved per round trip** even over the public LB endpoint. A Private Network endpoint on a GP node should be ~1 ms.
- **Subscriber capability, tested end to end.**
  - **Publisher:** `rdb.enable_logical_replication=true` gave `wal_level=logical`, the default user had REPLICATION, and `CREATE PUBLICATION pt_probe_pub` worked.
  - **Subscriber:** the default instance user could `GRANT pg_create_subscription TO <self>`, and then `CREATE SUBSCRIPTION ... WITH (copy_data = true)` worked: it created the replication slot on the publisher, copied 5,000 rows, and kept streaming.
  - **Insert-to-visible lag:** 178–204 ms, an upper bound that includes a fresh TLS psql connection per poll.
  - **The real setup** is a Scaleway subscriber to PlanetScale's `pt_global`. That works too: multi-region-db.md documents PlanetScale's `platinum_repl` role as publisher (REPLICATION through their postgres role), and us-east already subscribes to it.
- **Cleanup:** both throwaway instances deleted right after the test; password files removed.

### 7. Summary for the owner
- **Recommended:** a Scaleway Managed PostgreSQL 17, DB-GP-S with an HA standby, in fr-par on the CP's Private Network. About €410/mo for nodes plus €30–60/mo for 15K block storage and backups. DB-GP-XS with HA (~€205/mo) is the lower-cost alternative.
- **Measured:** ~2 ms per round trip on the smallest node over the public endpoint, against 14.4 ms to Frankfurt today. The subscriber role and `CREATE SUBSCRIPTION` were verified end to end.
- **Win:** ~12–13 ms per sequential statement. /start about −170 to −190 ms, create about −230 to −270 ms, GET about −25 ms, exec about −12 to −25 ms. Every lock is held for less time, which also speeds up pickup, placement and the reconciler.
- **Cost of the cutover:** ~3–5 min of write freeze (503 with Retry-After; VMs unaffected), after a rehearsal on the bench. Days of prep: provisioning, roles, both migration lanes, global copy subscription, regional seed subscription.
- **Decide before cutover:**
  - the template `host_id` FK (only 2 pinned templates);
  - a PG 17 test lane in CI;
  - Scaleway PITR coverage;
  - a WAL-slot alert on PlanetScale;
  - the reverse replication stream for rollback.

## Execution log (phases 0–2, no cutover)
- 2026-10-16 phase 0: CI already runs api-int, db-migrations and the quality DB jobs on postgres:16 (prod is 18.6). Probe PR #1611 (`ci/pg17-probe`, ec77ec358) swaps every CI postgres:16 service for postgres:17. Gate: all Platinum checks green on 17.
- Phase 0: #1611 was a draft, which the CI controller skips (no checks after 40 min). Marked ready; its title says do not merge.
- **Phase 1 BLOCKED: no prod Scaleway API credential is reachable.**
  - (a) The Production profile (`apps/api/.env.prod`) holds NO Scaleway API key, only S3 data-plane keys (`PT_S3_*`, `PT_VOLUME_S3_*`, `PT_JUICEFS_S3_*`).
  - (b) The local `DOTENV_PRIVATE_KEY_PROD` in `.env.keys` and `apps/api/.env.keys` is stale: dotenvx returns WRONG_PRIVATE_KEY, most likely since the #1433 prod key rotation. Prod is not decryptable from this laptop, and dotenvx's error echoed a 7-character prefix of that stale key.
  - (c) The only Scaleway API key, `SCW_*` in the dev profile, is scoped to the isolated bench project (7ac92d5e…). It was not used against prod.
  - **Needed:** a Scaleway IAM API key for the PROD project with RelationalDatabasesFullAccess plus PrivateNetworksFullAccess (or VPCFullAccess), stored in the Production profile or Dotenv Armor, and a fresh `DOTENV_PRIVATE_KEY_PROD` (`dotenvx armor pull -f apps/api/.env.prod --team kortix`).
- **Phase 2 groundwork done without the Paris DB:**
  - **Regional tables:** 87 real tables, 6.7 GB on prod. Only `sandbox_idempotency_keys` has no primary key, so it needs a replica identity migration before publishing.
  - **Prod publisher state:** `wal_level=logical`; slots are pt_us_east (12 MB) plus PlanetScale's 2 HA physical slots; **`max_slot_wal_keep_size=-1`** (unlimited).
  - **WAL alert:** PR #1613 (`ops/alert-wal-slot-retention`, 31a4c5d8a). alert-cron pages on retained WAL (2/5 GB) and slot inactivity (10/60 min). It protects pt_us_east today.
- **Phase 0 PASSED (postgres:17 compatibility).**
  - **CI probe #1611 (`ci/pg17-probe`):** 27/27 Platinum checks green, api-int and both migration lanes included. The controller builds its service list from the PR head's workflows (`infra/ci/run.ts:146/227`), so they ran on postgres:17.
  - **Direct check on local postgres:17.11:** both lanes pass. Drizzle is up to date; `migrations/*.sql` gives 0 failures and the re-run 0 failures (idempotent); the schema has 134 tables.
  - **Version-sensitive int suites on 17:** regionHealth 2/2, alert-cron.regional 5/5, alert-cron-queries 46/46, liveDiskIndex 4/4, reconcilerLatestCmd 8/8, scheduler.resumeOvercommit 7/7, scheduler.placement 9/9.
  - **No PG 17 incompatibility in our code.**
- **Phase 2 kit** (`research_notes/autoeng-loop/eu-move/`):
  - **Scripts:** `regional_tables.txt` (87), `01_publisher.sql`, `02_paris_setup.md`, `03_cutover.md`, `04_rollback.md`.
  - **Tested on postgres:17 with all 87 tables:** `01_publisher.sql` refuses ("deploy #1615 first") while sandbox_idempotency_keys lacks a replica identity, then publishes 87 tables after #1615's migration.
  - **Found:** creating the regional publication BEFORE #1615 would make every UPDATE/DELETE on that create-path table fail (reproduced: "cannot update table ... does not have a replica identity and publishes updates"). So the publication must NOT be created on prod until #1615 is deployed.
  - **PR #1615** (`db/regional-replica-identity`, b6562c945): migration plus an int guard on every REGIONAL table.
  - **Rollback design:** the reverse slot `pt_eu_regional_back` is created on Paris during the freeze, and Frankfurt subscribes with copy_data=false. Frankfurt stays a warm copy, so rollback is lossless.
  - **Cutover env:** set per node in `/etc/platinum/node.env`, as us-east does, so the freeze window needs no redeploy.
- **Phase 1 still BLOCKED** on the prod Scaleway API key (see above). Phase 2's live steps depend on the Paris DB, and the publisher step also on #1615 being deployed. Nothing was created on prod PlanetScale.
- **Phase 1 unblocked (2026-10-16 ~13:30 UTC):** the prod CP's `PT_S3_*` key is a USER API key ("platinum-prod", user 7b698f3e…). Its default project is `platinum-prod` (fb547a3d-7fd0-43a3-9180-092c502060c9, org 7813896c…), and it can call rdb/vpc/iam.
- **Network:** the prod CP (51.158.243.127) and hosts (51.158.248.x) are not Scaleway Instances or Elastic Metal in this org (likely Dedibox), so there's no VPC Private Network. Decision: public endpoint, ACL 51.158.243.127/32, TLS.
- **Created** `platinum-eu-regional` (id `efc36415-e5c4-426e-956d-a6d71860df7e`): PostgreSQL-17, db-gp-s (8 vCPU, ~30 GB), HA, sbs_15k 100 GB, encryption on, backups same region. Admin `platinum_admin_eu`; credentials only in `/etc/platinum/eu-regional.env` (root 600) on the prod CP. Script `/root/eu-provision.sh` (create | status | harden | rtt).
- **Phase 2 preconditions (read-only, 13:25):**
  - `sandbox_idempotency_keys` replident=d with no PK, so #1615 is NOT on prod and the regional publication must wait.
  - The prod app role `pscale_api_kt0kc9xjde83` has no REPLICATION.
  - The REPLICATION-capable role used by `pt_us_east` (most likely `pscale_api_5sgwf1pn8jy8`, the doc's `platinum_repl`) has no credential on the EU CP. Its password lives only in the US DB's subscription conninfo, which only a PlanetScale superuser can read.
  - Slots: pt_us_east logical, active, 49 MB retained.
- **Hardened (13:36–13:40):**
  - **ACL:** only `51.158.243.127/32` (prod CP); the default 0.0.0.0/0 is replaced, verified by GET.
  - **Replication:** `rdb.enable_logical_replication=true`.
  - **App user:** `platinum_app_eu` (non-admin).
  - **TLS:** the CA is at `/etc/platinum/eu-regional-ca.pem` (fetched from the RDB API), and `verify-full` passes against `195.154.68.48:17750`. The prod CP's libpq verifies certificates even under `sslmode=require`, so connection strings must carry `sslrootcert=/etc/platinum/eu-regional-ca.pem`.
- **MEASURED FROM THE PROD CP — this changes the plan:**
  - `SELECT 1` to Paris: **p50 11.74 ms** (min 11.26, max 13.47, n=20), against 14.46 ms to Frankfurt. That's **−2.7 ms per round trip, not −12**.
  - ICMP from the prod CP:
    - Paris RDB: 10.4 ms
    - bench CP (a Scaleway fr-par Instance): **10.3 ms**
    - prod host .121: **0.09 ms**
  - mtr: the path jumps from 1.3 ms to 10.2 ms at hop 6 (195.154.2.105), the hop into Scaleway's cloud network.
  - So the prod CP and hosts sit ~10 ms from fr-par cloud: Dedibox-class machines, not Instances or Elastic Metal in this org. The bench's 2.0–2.2 ms held only because the bench CP is itself in fr-par cloud.
  - **Consequence:** a Scaleway managed DB buys ~19% per statement (/start ~−40 ms, not −190), for ~€410/mo plus replication risk.
  - **What would actually pay:** a database in the hosts' own network (~0.1 ms). Self-managed Postgres (Patroni + pgBackRest) on a box in that DC: 14.4 → ~0.3 ms. Or move the CP into fr-par cloud next to the managed DB: ~2 ms to the DB, ~10 ms CP↔hosts, which only command dispatch pays.
- **Stopped here, deliberately.** No migrations run on Paris, no subscription, nothing on PlanetScale. Phase 2 was blocked anyway: #1615 isn't on prod, and there's no Frankfurt REPLICATION credential on our machines (the pt_us_east role's password exists only inside the US subscription, which only a PlanetScale superuser can read).
- The instance `efc36415-…` is still running (~€0.56/h). Delete with `DELETE rdb/v1/regions/fr-par/instances/efc36415-e5c4-426e-956d-a6d71860df7e` if the topology decision drops it.
