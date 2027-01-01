-- Hot pause (apps/api/src/hotPause.ts), its capacity hold.
--
-- host_recent_reservations.sandbox_id: the stopped box a hot pause's capacity hold keeps booked, so the end
-- of that pause takes its hold away. NULL for every placement's reservation and every existing row: a
-- nullable column with no default is a catalog-only ADD. Expand-only. Its own migration, apart from 0282's
-- sandboxes column, so this transaction locks only this table.
ALTER TABLE "host_recent_reservations" ADD COLUMN IF NOT EXISTS "sandbox_id" text;
