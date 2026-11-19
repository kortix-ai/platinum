-- Exclusive mounts: a volume with one writer, fenced like a root disk
-- (docs/internal/ptxp-v2.md, the work volume).
--
-- volume_mounts.exclusive: while this mount is live no other mount of the
-- volume exists, its commits only fast-forward the head on its host and
-- generation (never a side commit or a merge), and a start waits for its
-- last session's writes. Off for every existing row.
--
-- volumes.delete_with_sandbox: the volume belongs to the sandbox attached_to
-- names and is deleted once that sandbox is (reapRootVolumes): a create's
-- exclusive mount with delete_with_sandbox, or the copy a fork of a
-- root-volume sandbox made of the source's exclusive mount. Root volumes say
-- the same with mount_path '/'.
ALTER TABLE "volume_mounts" ADD COLUMN "exclusive" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "volumes" ADD COLUMN "delete_with_sandbox" boolean DEFAULT false NOT NULL;
