-- sandboxes.gpu_model: the GPU model a sandbox last started on, as the PCI id its host reports
-- (hosts.metadata.gpus[].model), for the per-model GPU price (apps/api/src/gpuPricing.ts). gpu_type is what the
-- create asked for, NULL for any model, so it cannot say. A nullable column with no default is a catalog-only ADD;
-- no backfill: a GPU sandbox that is already running is priced at the default until its next start. Expand-only.
-- One table per migration (0287 is the usage segments' columns), as in 0282.
ALTER TABLE "sandboxes" ADD COLUMN IF NOT EXISTS "gpu_model" text;--> statement-breakpoint
-- Stamped by a trigger, not by application code, for the same reason placed_pool is (0135): host_id and started_at
-- are written from many sites, and one that forgets bills the wrong model. At the START, not when host_id changes: a
-- failover moves host_id first and settles what ran on the old host after, which must still find the old model.
-- Only a sandbox with GPUs reads its host. Every GPU of the host must be the same model, the rule a create with a
-- gpu_type is placed by (gpuModels.ts gpuTypeGate): otherwise nothing says which one it got, and it is NULL.
CREATE OR REPLACE FUNCTION sandbox_stamp_gpu_model() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  NEW.gpu_model := (
    SELECT CASE WHEN count(DISTINCT lower(g->>'model')) = 1 AND count(*) = count(g->>'model') THEN min(lower(g->>'model')) END
      FROM hosts h
     CROSS JOIN LATERAL jsonb_array_elements(
             CASE WHEN jsonb_typeof(h.metadata->'gpus') = 'array' THEN h.metadata->'gpus' ELSE '[]'::jsonb END) g
     WHERE h.id = NEW.host_id);
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE OR REPLACE TRIGGER trg_sandbox_gpu_model
  BEFORE INSERT OR UPDATE OF started_at ON "sandboxes"
  FOR EACH ROW
  WHEN (NEW.gpus > 0 AND NEW.started_at IS NOT NULL)
  EXECUTE FUNCTION sandbox_stamp_gpu_model();
