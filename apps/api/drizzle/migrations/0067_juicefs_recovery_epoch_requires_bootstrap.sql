-- A JuiceFS filesystem recovery epoch is a fence ON a filesystem. Before one
-- has been bootstrapped there is nothing for it to protect, and its only
-- effect is to fence `POST /v1/volumes/bootstrap` -- the operation that would
-- create the filesystem. `bootstrap` is deliberately NOT in
-- mayRunDuringFilesystemRecovery (it is a genuine destructive mutation once a
-- filesystem exists), so such an epoch is absorbing: nothing can clear it.
--
-- A host agent that had never observed a root client used to report a
-- root-recovery incident with a previous generation fabricated from its own
-- process start time. On a host whose filesystem had never been formatted,
-- that opened exactly this unclearable epoch, and the record backing it could
-- never be acknowledged. recordJuicefsFilesystemRecoveryIncident now refuses
-- an incident when no bootstrap row is `ready`; this backfill retires the rows
-- the old behaviour already created.
--
-- Scope is deliberately narrow. Only a `manual_required` epoch is retired, and
-- only when BOTH of the following hold, so no live write fence is dropped:
--   * no Development bootstrap row is `ready` -- i.e. the epoch never had a
--     filesystem to protect; and
--   * the epoch owns no resource fence -- no volume and no Git project still
--     carries its incident id.
-- Every other epoch, including a `manual_required` one on a real filesystem,
-- is left exactly as it is for an operator.
--
-- `completed` is the correct terminal state rather than a delete:
-- ensureFilesystemRecoveryEpoch atomically re-binds a `completed` singleton for
-- the next genuine incident, and getOrCreateJuicefsOperation fences only on
-- state <> 'completed'. manual_required_at/manual_resolution are cleared to
-- match that same re-bind reset, and the row keeps its incident id as history.

UPDATE "juicefs_filesystem_recovery_epochs" e
   SET "state" = 'completed',
       "completed_at" = now(),
       "manual_required_at" = NULL,
       "manual_resolution" = NULL,
       "updated_at" = now()
 WHERE e."state" = 'manual_required'
   AND NOT EXISTS (
     SELECT 1 FROM "juicefs_filesystem_bootstraps" b
      WHERE b."namespace" = e."namespace" AND b."state" = 'ready'
   )
   AND NOT EXISTS (
     SELECT 1 FROM "volumes" v
      WHERE v."juicefs_quota_recovery_incident_id" = e."incident_id"
   )
   AND NOT EXISTS (
     SELECT 1 FROM "juicefs_git_projects" p
      WHERE p."quota_repair_incident_id" = e."incident_id"
   );
