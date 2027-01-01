-- Backfill env_var_keys (drizzle 0137) for the LIVE sandboxes only.
--
-- New and patched rows get it from the sandboxes_env_derived trigger. Rows left
-- NULL (archived, deleted) still work: the API falls back to reading env_vars for
-- them, which is the cost every row pays today. The live set is what exec, GET
-- and the process routes touch all day (~7k rows on prod 2026-10-16), so that is
-- what this pays for. Outside a transaction on purpose (hand lane, psql
-- autocommit): one statement, a few seconds, row locks only on the rows it
-- writes. It does not name env_vars, so the trigger does not fire and
-- env_version stays as it is. Idempotent: rerunning finds nothing NULL.
UPDATE sandboxes
   SET env_var_keys = CASE WHEN jsonb_typeof(env_vars) = 'object'
       THEN COALESCE((SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(env_vars) AS k), '{}'::text[])
       ELSE '{}'::text[] END
 WHERE env_var_keys IS NULL
   AND deleted_at IS NULL
   AND state NOT IN ('archived', 'deleted');
