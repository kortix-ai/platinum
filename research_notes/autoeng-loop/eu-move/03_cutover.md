# 03 — EU cutover to the Paris regional DB (night window, ~3–5 min write freeze)

Precondition: 02_paris_setup.md steps 1–5 are done; lag has been ~0 for ≥ 1 h; the bench rehearsal (bench CP + throwaway Paris DB + a local "Frankfurt") passed this exact list.

1. **T-10 min: announce.** Set the admin maintenance banner if one exists; otherwise a status note.
2. **Freeze.** On every EU CP node, `systemctl stop platinum-control-plane@blue platinum-control-plane@green`, plus the alert cron timer.
   - Caddy answers 503 with Retry-After; hosts keep running VMs and buffer heartbeats.
   - Confirm no app connections remain on Frankfurt: `SELECT count(*) FROM pg_stat_activity WHERE usename = '<eu app role>'` is 0.
3. **Drain the seed.** On Frankfurt, wait until `pg_wal_lsn_diff(pg_current_wal_lsn(), confirmed_flush_lsn)` for `pt_eu_regional_move` is 0. Then on Paris:
   `ALTER SUBSCRIPTION pt_eu_regional_move DISABLE; ALTER SUBSCRIPTION pt_eu_regional_move SET (slot_name = NONE); DROP SUBSCRIPTION pt_eu_regional_move;`
   On Frankfurt: `SELECT pg_drop_replication_slot('pt_eu_regional_move'); DROP PUBLICATION pt_eu_regional_move;`
4. **Sequences** (4 regional; logical replication doesn't carry them). For each of sandbox_deletions_id_seq, billing_writer_fence_hits_id_seq, volume_billing_intervals_id_seq and volume_merge_jobs_seq_seq: read `last_value` on Frankfurt, then on Paris run `SELECT setval('<seq>', <fra last_value> + 1000)`.
5. **Reverse stream for rollback.** Do this while frozen, so it captures every Paris write from the first one:
   - On Paris: `CREATE PUBLICATION pt_eu_regional_back FOR TABLE <87>;` then `SELECT pg_create_logical_replication_slot('pt_eu_regional_back', 'pgoutput');`
   - Frankfurt subscribes later (04_rollback.md), with `create_slot = false, copy_data = false`. From the slot's start it carries every Paris write back, so Frankfurt stays a warm, complete copy.
6. **Swap env per node.** In `/etc/platinum/node.env` (root 0600, written via stdin, never printed):
   - `DATABASE_URL` = Paris app role (`sslmode=verify-full`);
   - `PT_DATABASE_URL_GLOBAL` = Frankfurt `platinum_global_writer`;
   - `PT_HOME_REGION=eu-west` (unchanged; EU stays home);
   - `PT_DB_POOL_MIN=4`.
   This is the same mechanism us-east uses. Afterwards, also land it in the Production dotenvx profile (docs/env-management.md), so a redeploy can't revert it.
7. **Unfreeze.** Start blue (then green) and the alert timer. Verify:
   - `curl /health`;
   - deploy-cp's public and authenticated smoke;
   - one create/stop/start/delete on a Kortix canary org;
   - `SELECT max(created_at) FROM host_commands` on Paris is newer than the unfreeze;
   - a write to a GLOBAL table as `platinum_app_eu` fails with permission denied;
   - `platinum_global_replication_healthy` = 1.
8. **Measure.** `SELECT 1` RTT from the CP (target ~1–2 ms), then `prod_cp_metric.py --metric start503` and `--metric create_pickup` with placebos, and the CP [req] p50s for GET, exec, start and create before and after.
9. **Decision point, T+30 min.** All green: keep. Any smoke failure, or 5xx above baseline: 04_rollback.md (no data loss, since Frankfurt is warm).
10. **After a week of stability.** Drop the reverse stream, then revoke the EU app role's writes on Frankfurt's REGIONAL tables. Keep the tables a week as a cold copy, then truncate.
