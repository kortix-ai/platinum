ALTER TABLE "sandboxes" ADD COLUMN "env_var_keys" text[];--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN "env_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- env_var_keys and env_version are DERIVED from env_vars, here, for every writer
-- (create, PATCH /:id/env, fork, clone, compat routes, raw SQL), so no code path
-- can forget them. The hot routes (exec, GET /:id, proc_*) read these two small
-- columns instead of env_vars, an average 24 KB TOASTed jsonb (prod 2026-10-16).
-- `UPDATE OF env_vars`: the trigger only runs when a statement names the column,
-- so the many state/metadata writes per sandbox never pay for it.
CREATE OR REPLACE FUNCTION sandboxes_env_derived() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.env_vars IS DISTINCT FROM OLD.env_vars THEN
    NEW.env_var_keys := CASE WHEN jsonb_typeof(NEW.env_vars) = 'object'
      THEN COALESCE((SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(NEW.env_vars) AS k), '{}'::text[])
      ELSE '{}'::text[] END;
    IF TG_OP = 'UPDATE' THEN
      NEW.env_version := OLD.env_version + 1;
    END IF;
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
DROP TRIGGER IF EXISTS sandboxes_env_derived ON sandboxes;--> statement-breakpoint
CREATE TRIGGER sandboxes_env_derived BEFORE INSERT OR UPDATE OF env_vars ON sandboxes
  FOR EACH ROW EXECUTE FUNCTION sandboxes_env_derived();
