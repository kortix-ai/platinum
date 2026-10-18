# 04 — Rollback from the Paris regional DB (no data loss)

The cutover (03, step 5) created the slot `pt_eu_regional_back` on Paris while writes were frozen. Every Paris write since then is retained there.

**Keep Frankfurt warm.** Right after the cutover verifies, run this on Frankfurt as the owner:
```sql
CREATE SUBSCRIPTION pt_eu_regional_back CONNECTION :'paris_repl'
  PUBLICATION pt_eu_regional_back
  WITH (create_slot = false, slot_name = 'pt_eu_regional_back', copy_data = false, origin = none);
```
- Frankfurt now applies every Paris regional write. The EU app no longer writes to Frankfurt's regional tables, so nothing conflicts.
- PlanetScale can subscribe through role membership in `pg_create_subscription` (docs/multi-region-db.md).
- Paris holds WAL for this slot. Paris has no alert-cron; watch it from the CP, which can query Paris read-only.

**Rollback:**
1. Freeze: stop the EU CP colors.
2. On Frankfurt, wait until `pt_eu_regional_back` has applied everything; the Paris slot's `confirmed_flush_lsn` equals `pg_current_wal_lsn()`.
3. On Frankfurt, `DROP SUBSCRIPTION pt_eu_regional_back` (with `slot_name = NONE` first if the slot should stay). Advance the 4 regional sequences on Frankfurt past Paris's `last_value`.
4. On every EU CP node: remove `DATABASE_URL` and `PT_DATABASE_URL_GLOBAL` from `/etc/platinum/node.env`, so the profile's Frankfurt URL applies again. Revert the profile too if it was changed.
5. Unfreeze, then smoke as in 03 step 7. Re-seed Paris later if the move is retried.

**Rehearse on the bench** (bench CP + a throwaway Paris DB + a local Postgres "Frankfurt"): cutover → writes → rollback → row counts identical. Do this before the prod window.
