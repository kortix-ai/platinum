-- sandbox_stamp_gpu_model (0286): a host whose GPUs are several boards of one named type (h100 SXM5 and PCIe) stamps
-- that name. It stamped nothing, so its GPUs cost the default price although they are all the type a create asks for.
-- One board still stamps its PCI id, and GPUs of several types nothing. The list is every type of gpuModels.ts
-- GPU_TYPES with more than one board; gpuModelStamp.int.test.ts fails when the two differ. Expand-only.
CREATE OR REPLACE FUNCTION sandbox_stamp_gpu_model() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  NEW.gpu_model := (
    SELECT CASE WHEN count(*) <> count(g->>'model') THEN NULL
                WHEN count(DISTINCT lower(g->>'model')) = 1 THEN min(lower(g->>'model'))
                WHEN count(*) = count(t.name) AND count(DISTINCT t.name) = 1 THEN min(t.name) END
      FROM hosts h
     CROSS JOIN LATERAL jsonb_array_elements(
             CASE WHEN jsonb_typeof(h.metadata->'gpus') = 'array' THEN h.metadata->'gpus' ELSE '[]'::jsonb END) g
      LEFT JOIN (VALUES
             ('a100', '10de:20b0'), ('a100', '10de:20b1'), ('a100', '10de:20f1'),
             ('a100-80gb', '10de:20b2'), ('a100-80gb', '10de:20b5'),
             ('h100', '10de:2330'), ('h100', '10de:2331'),
             ('h200', '10de:2335'), ('h200', '10de:233b'),
             ('rtx-pro-4500', '10de:2c31'), ('rtx-pro-4500', '10de:2c3a'),
             ('rtx-pro-6000', '10de:2bb1'), ('rtx-pro-6000', '10de:2bb4'), ('rtx-pro-6000', '10de:2bb5')
           ) t(name, id) ON t.id = lower(g->>'model')
     WHERE h.id = NEW.host_id);
  RETURN NEW;
END;
$$;
