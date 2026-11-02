# 02 — Paris regional DB setup (phase 1 + 2, no cutover)

Connection strings stay in env files read through stdin; they are never on argv and never printed.

| var | role / target |
|---|---|
| `FRA_ADMIN` | PlanetScale Frankfurt, owner role (`postgres` via PlanetScale) |
| `FRA_REPL` | PlanetScale Frankfurt, `platinum_repl` (REPLICATION; already used by pt_us_east) |
| `PAR_ADMIN` | Paris, `platinum_admin_eu` (owner + `pg_create_subscription`) |
| `PAR_APP` | Paris, `platinum_app_eu` (`pg_read_all_data` + writes on REGIONAL only) |

## 0. Preconditions
- #1611 green, so the code and both migration lanes pass on postgres:17.
- #1615 deployed to prod: `sandbox_idempotency_keys` has `REPLICA IDENTITY USING INDEX`. `01_publisher.sql` refuses to run without it.
- #1613 deployed to prod: alert-cron pages on retained WAL (2/5 GB) and slot inactivity (10/60 min).

## 1. Provision (prod Scaleway project)
```sh
scw rdb instance create name=platinum-eu-regional engine=PostgreSQL-17 node-type=DB-GP-S \
  is-ha-cluster=true volume-type=sbs_15k volume-size=100GB \
  backup-schedule-frequency=24 backup-schedule-retention=14 region=fr-par \
  init-endpoints.0.private-network.private-network-id=<CP PN id> \
  user-name=platinum_admin_eu password=@<file> tags.0=platinum tags.1=eu-regional
scw rdb setting set instance-id=<id> settings.0.name=rdb.enable_logical_replication settings.0.value=true
```
- If the CP isn't on a Private Network, use the public endpoint with an ACL limited to the CP (51.158.243.127) and `sslmode=verify-full`.
- Measure from the prod CP: `SELECT 1` x20, target ~1–2 ms.

## 2. Roles and schema (Paris)
```sql
-- as platinum_admin_eu
GRANT pg_create_subscription TO platinum_admin_eu;
CREATE ROLE platinum_app_eu LOGIN PASSWORD :'app_pw';   -- psql -v app_pw=... from a file, never argv
GRANT pg_read_all_data TO platinum_app_eu;
```
- Run both migration lanes as `platinum_admin_eu` (`PGSSLMODE=require`): `cd apps/api && DATABASE_URL=$PAR_ADMIN bun run db:migrate`, then `for f in migrations/*.sql` (skip `bauth_cutover.sql`) `psql -v ON_ERROR_STOP=1`.
- Per-table writes on REGIONAL for the app role, then revoke the global ones: `bun scripts/regional-grants.ts revoke platinum_app_eu | psql "$PAR_ADMIN"`.

## 3. Global copies (permanent): Paris subscribes to pt_global
```sql
-- on Paris as platinum_admin_eu; conninfo of FRA_REPL passed via \set from a file
CREATE SUBSCRIPTION pt_eu_paris CONNECTION :'fra_repl' PUBLICATION pt_global WITH (copy_data = true);
```

## 4. Regional seed (temporary): Frankfurt publishes, Paris subscribes
- On Frankfurt as `FRA_ADMIN`: `psql -v ON_ERROR_STOP=1 -f 01_publisher.sql`. The guard refuses unless every regional table has a replica identity. Tested on PG 17: it refuses before #1615 and creates 87 tables after it.
- On Paris: `CREATE SUBSCRIPTION pt_eu_regional_move CONNECTION :'fra_repl' PUBLICATION pt_eu_regional_move WITH (copy_data = true);`
- ~6.7 GB initial copy. Watch `SELECT srsubstate, count(*) FROM pg_subscription_rel GROUP BY 1` (all 'r') and lag on Frankfurt: `pg_wal_lsn_diff(pg_current_wal_lsn(), confirmed_flush_lsn)` for slot `pt_eu_regional_move`.
- The #1613 alert covers both new slots.

## 5. Verify before any cutover
- **Row counts per regional table, Paris vs Frankfurt.** Equal at a quiet moment, or within the in-flight delta.
- **Lag held near 0 for ≥ 1 h.**
- **No apply errors:** `SELECT * FROM pg_stat_subscription_stats`.
- **Abort at any point:** on Paris, `DROP SUBSCRIPTION pt_eu_regional_move` (this also drops the slot on Frankfurt); on Frankfurt, `DROP PUBLICATION pt_eu_regional_move`. Prod is untouched otherwise.
