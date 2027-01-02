# A root disk whose last session could not be saved

Incident 2026-10-27: a PTXP development box (`main`, about 4.2 million files:
several pnpm worktrees with their `node_modules`, the pnpm store, Docker's
data) outgrew the index walk budget (`over 256 MiB of paths`). Every commit
failed for about four hours while the mount only read "degraded"; the stop
then dropped its 14.6 GB of unsaved writes (vold discarded a too-large
mount's overlay on close) and the close never reached the control plane, so
the stopped sandbox's root mount read `mounted` for good and every start
answered `root_volume_busy`.

## What changed

1. **The index no longer has a whole-tree path ceiling.** A commit's delta
   that cannot place every change used to diff a *full walk* of the image
   against the base, building every path of the tree first. It now diffs
   directory by directory (`volimg/delta.go` `fullDiff`), keeping only what
   changed, so a tree of millions of unchanged files costs reads, not the
   budget. The budget (`volimg.MaxWalkBytes`) is memory, not path bytes: a
   kept path costs about 900 bytes plus 4 per path byte, and only paths a
   walk keeps are charged. It is an eighth of the host's RAM, at least
   12 GiB (about eight million 136-byte paths), and the walks running at
   once on a host share it; a walk also stops at half the host's
   MemAvailable when it started. Those two are retried as transient
   errors, not `tree_too_large`. An operator can set it per host without a
   build: `PT_VOL_WALK_MAX_MIB` in `/etc/platinum/host.env` (the vold
   daemon reads it at start; the env fingerprint makes the agent hand off
   to a new daemon). The older `PT_VOL_WALK_MAX_PATH_MIB` (path bytes)
   still counts, times 16, and only ever raises the default.
2. **A too-large tree never drops writes.** vold keeps a closed mount's
   overlay whatever its commit error, retries at the tree-too-large backoff
   (30 s doubling to 15 min) and reports the mount `unflushed` with code
   `tree_too_large`. It alerts once (`vold.mount_stranded`). Writes are dropped
   only where they can never land: an explicit discard, a generation the
   control plane fenced (the sandbox started elsewhere), a deleted volume.
3. **The next start never boots without them.** `repointRootMount` refuses a
   start whose root mount still holds unsaved writes:
   - `root_volume_unsaved` (409) when the cause is a tree too large to index,
     with `dirty_bytes`, `last_commit_at`, `host_id` and the raw error. The
     writes stay on the old host and keep retrying; fork the sandbox to keep
     working from the last save meanwhile.
   - `root_volume_flushing` / `root_volume_busy` (409) otherwise, as before.
4. **A lost close no longer wedges the sandbox.** A start that meets a busy
   root mount of a *stopped* sandbox whose last report is older than two
   minutes asks the old host (`volume.status`, read-only): does vold hold
   the mount, and is any generation of it on disk? Only when the host holds
   nothing is the mount released (`parked`; its error says that writes not
   saved by then are gone and the volume is at its last commit). A host
   that still holds it keeps it (`unflushed` when closed with writes). No
   answer (host down, older agent) changes nothing.
5. **Degraded is loud.** The sandbox API carries the root mount's state and
   error (`root_disk.warning`), and `ptxp ls/status` and the box's
   `/run/pt/context.md` show it.

## Operator notes

- Where a stranded mount's data lives: `<data root>/vol/mounts/<mount id>/g<gen>`
  on the old host. `host-diagnostics.yml` with `mount=vm_...` prints its
  journal trail and what is on disk.
- A mount whose state cannot be read when the volume daemon starts again
  (alert `vold.mount_state_unreadable`) is reported `lost`, and its volume
  goes on from its last commit. Its directory, with the unsaved writes, is
  kept for 7 days: `<data root>/vol/unreadable/<mount id>.g<gen>`.
- To save a stranded mount whose tree is still too large: raise
  `PT_VOL_WALK_MAX_MIB` on that host and restart the agent; the next
  retry commits it and the sandbox starts.
