-- Only bounded fresh private creates use this check. A refusal aborts the
-- WHOLE optimistic attempt, including capacity, key and billing writes. The
-- caller retries once with unchanged ordinary mount preparation. Old callers
-- omit required in their plan and remain optional-node-only (rolling deploy).
CREATE OR REPLACE FUNCTION sandbox_spawn_validate_mount_plan(p_sandbox text, p_org text, p_plan jsonb)
RETURNS void LANGUAGE plpgsql VOLATILE AS $$
DECLARE p jsonb; m volume_mounts; v volumes; c volume_commits; si volume_subimages; h text;
BEGIN
  SELECT host_id INTO h FROM sandboxes WHERE id = p_sandbox AND org_id = p_org;
  IF h IS NULL OR NOT EXISTS (SELECT 1 FROM hosts WHERE id = h AND vol_v >= 2)
     OR EXISTS (SELECT 1 FROM sandbox_scratch_disks WHERE id = p_sandbox) THEN
    RAISE EXCEPTION USING ERRCODE = 'PTA05', MESSAGE = 'terminal mount host requires ordinary preparation';
  END IF;
  IF jsonb_array_length(p_plan) = 0 OR
     (SELECT count(*) FROM volume_mounts WHERE sandbox_id = p_sandbox AND unmounted_at IS NULL) <> jsonb_array_length(p_plan) THEN
    RAISE EXCEPTION USING ERRCODE = 'PTA05', MESSAGE = 'terminal mount set changed';
  END IF;
  FOR p IN SELECT value FROM jsonb_array_elements(p_plan) LOOP
    SELECT * INTO m FROM volume_mounts WHERE id = p->>'id' FOR UPDATE;
    SELECT * INTO v FROM volumes WHERE id = p->>'volumeId';
    IF m.id IS NULL OR m.sandbox_id <> p_sandbox OR m.org_id <> p_org OR m.host_id IS DISTINCT FROM h
       OR m.volume_id IS DISTINCT FROM p->>'volumeId' OR m.mount_path IS DISTINCT FROM p->>'mountPath'
       OR m.sub_path IS DISTINCT FROM p->>'subPath' OR m.read_only IS DISTINCT FROM (p->>'readOnly')::boolean
       OR m.generation <> 1 OR m.state <> 'pending' OR m.unmounted_at IS NOT NULL OR m.retry_at IS NOT NULL
       OR m.exclusive OR m.required IS DISTINCT FROM COALESCE((p->>'required')::boolean, false) OR m.pinned_commit_id IS NOT NULL OR m.rpo_target_override_s IS NOT NULL
       OR m.base_commit_id IS DISTINCT FROM p->>'baseCommitId' OR m.mounted_commit_id IS DISTINCT FROM p->>'mountedCommitId'
       OR m.replica_id IS NOT NULL
       OR NOT COALESCE(((NOT m.required AND m.share_requested = 'node' AND m.share_effective = 'private')
               OR (m.required AND m.share_requested IS NULL AND m.share_effective IS NULL
                   AND m.share_fallback_reason IS NULL)), false)
       OR m.share_fallback_reason IS DISTINCT FROM p->>'shareFallbackReason'
       OR v.id IS NULL OR v.org_id <> p_org OR v.deleted_at IS NOT NULL OR v.delete_with_sandbox IS DISTINCT FROM false
       OR v.sync_mode IS DISTINCT FROM p->>'syncMode' OR COALESCE(v.vol_format, 1) <> (p->>'volFormat')::integer
       OR COALESCE(v.durability, 'async') IS DISTINCT FROM p->>'durability'
       OR (v.forked_from_volume_id IS NOT NULL) IS DISTINCT FROM (p->>'fork')::boolean
       OR EXISTS (SELECT 1 FROM volume_mounts e WHERE e.volume_id = m.volume_id AND e.unmounted_at IS NULL
                   AND (e.mount_path = '/' OR e.exclusive) AND e.id <> m.id) THEN
      RAISE EXCEPTION USING ERRCODE = 'PTA05', MESSAGE = 'terminal mount plan requires ordinary preparation';
    END IF;
    SELECT * INTO c FROM volume_commits WHERE id = m.mounted_commit_id AND volume_id = m.volume_id;
    IF c.id IS NULL OR c.id IS DISTINCT FROM p->'commit'->>'commitId' THEN
      RAISE EXCEPTION USING ERRCODE = 'PTA05', MESSAGE = 'terminal mount commit disappeared';
    END IF;
    IF m.sub_path <> '' THEN
      SELECT * INTO si FROM volume_subimages WHERE volume_id = m.volume_id AND commit_id = c.id AND sub_path = m.sub_path;
      IF si.volume_id IS NULL OR si.image_sha IS DISTINCT FROM p->'commit'->>'imageSha'
         OR si.index_sha IS DISTINCT FROM p->'commit'->>'indexSha' OR si.size_bytes <> (p->'commit'->>'sizeBytes')::bigint
         OR m.sub_path IS DISTINCT FROM p->'commit'->>'subPath' THEN
        RAISE EXCEPTION USING ERRCODE = 'PTA05', MESSAGE = 'terminal mount folder image changed';
      END IF;
    ELSE
      IF COALESCE(p->'commit'->>'subPath', '') <> ''
         OR c.image_sha IS DISTINCT FROM p->'commit'->>'imageSha'
         OR COALESCE(c.index_sha, '') IS DISTINCT FROM p->'commit'->>'indexSha' OR c.size_bytes <> (p->'commit'->>'sizeBytes')::bigint THEN
        RAISE EXCEPTION USING ERRCODE = 'PTA05', MESSAGE = 'terminal mount commit bytes changed';
      END IF;
    END IF;
  END LOOP;
  PERFORM set_config('pt.mount_plan', p_sandbox, true);
END $$;
