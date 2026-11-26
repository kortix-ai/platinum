-- The billing trigger reads its open interval through the index again.
--
-- volume_billing_capture_resource passed TG_TABLE_NAME (type name, collation
-- "C") to volume_billing_record(source text, ...). A PL/pgSQL function takes
-- its input collation from its arguments, and its text variables take that
-- collation, so every comparison in it ran under "C": source_kind = source,
-- resource_id = rid. volume_billing_intervals_open_uq is built with the
-- database's collation, which cannot serve an equality under another one, so
-- each of the function's reads of the open interval (the no-op check, the
-- close's lookup, the locked read) was a sequential scan of the table, on
-- every INSERT, UPDATE and DELETE of a volume, a scratch disk or a Worker
-- folder. Prod 2026-11-25: ~3 sequential scans of volume_billing_intervals a
-- second, 6.8 at peak, ~19k rows read for each volume write's one row.
--
-- The name is passed as text in the database's collation. Equality on text
-- answers the same under either, so what the function records is unchanged;
-- it now reads the interval by (source_kind, resource_id) through the index.
-- Expand-only: the function keeps its signature and every caller.
CREATE OR REPLACE FUNCTION volume_billing_capture_resource() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 PERFORM volume_billing_record(TG_TABLE_NAME::text COLLATE "default",CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END,TG_OP='DELETE');
 RETURN NULL;
END $$;
