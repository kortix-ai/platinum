package main

// Staging for the stop-snapshot S3 upload: the immutable tree the uploader reads.
//
// THE RACE THIS CLOSES. pauseAndSave hands its per-sandbox mutex to an async
// goroutine that chunk-reads the sandbox's rootfs + memory image and pushes them
// to S3 under a 30-minute deadline. That mutex makes the next PAUSE wait. It
// never made the next START wait — nothing in loadAndResume ever acquired it —
// so a /start relaunched the guest on the SAME rootfs.ext4 inode the uploader
// was still walking (cas.ChunkAndUpload opens the file once and ReadAt's it
// chunk after chunk). The guest wrote underneath the reader and the manifest
// that got published stitched chunks from before and after the restart into one
// "image": a torn rootfs paired with pause-time RAM.
//
// It is silent at every step that could have caught it. The stop succeeds, the
// upload succeeds, the refs POST succeeds, /start succeeds. The only place it
// surfaces is a cross-host resume — a different host, days later, restoring a
// snapshot nothing on this host ever said was bad. Rapid stop→start cycles are
// the trigger, and that is exactly the customer workload being re-enabled.
//
// THE FIX IS #596's, unchanged. The uploader reads a REFLINK CLONE taken while
// the VM is down; it never opens a live file again. cp --reflink=always issues
// FICLONE, which XFS performs under the inode locks after flushing dirty pages,
// so the clone is atomic and the live rootfs is free the instant it returns.
// /start never waits for S3, and there is nothing left for a writer to tear.
//
// --reflink=always, NEVER =auto. A silent full byte copy would itself read a
// moving target and reintroduce the tearing this exists to prevent. Same
// refusal, same reason, as sandbox.backup (main.go).
//
// WHAT A STAGING FAILURE ACTUALLY COSTS — it is NOT "it falls back to rsync".
// There is no rsync on this fleet. With no fresh refs in the DB,
// crossHostTransferRefusal (apps/api/src/migration.ts) THROWS before any
// transfer command is enqueued, because host→host ssh is not permitted between
// DCs; that guard exists because the CP used to enqueue the doomed command, sit
// on a 10-minute deadline, fail, and PAGE for it (prod 2026-08-04, five times).
// So the real consequence is: until this sandbox next stops and uploads
// successfully, it CANNOT BE LIVE-MIGRATED OFF THIS HOST at all, and evacuating
// it degrades to sandbox.archive — which does free the host and does let the box
// start anywhere, but it is the offline path, not a migration. That matters most
// on a pressured host (diskPressureHighWaterPct=85 is where hosts sit before a
// drain) because ENOSPC is the realistic way this staging fails, and it is
// correlated with the moment evacuation is needed.

import (
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// snapUploadStagingDir is where a sandbox's clone lives while it uploads.
//
// Deliberately OUTSIDE vms/<id>: sandbox.archive tars the whole jaildir (a clone
// in there would double the tarball), and both sandbox.delete and the heartbeat
// reapDisk path RemoveAll it. Neither waits for an upload goroutine — the
// sandbox-busy hold (markSandboxBusy, recovery_pending.go) is taken at the
// command-dispatch choke point and released when the stop COMMAND returns, not
// when its upload finishes.
//
// SO THOSE THREE CAN NOW ALL RUN UNDER A LIVE UPLOAD, and that is a change worth
// naming rather than discovering. Before this, a jaildir that vanished mid-upload
// broke the uploader's next open and the HasRootfs && HasMemory guard refused to
// publish anything. Now the upload reads a tree none of them touch, so it
// COMPLETES and publishes refs for a sandbox that may since have been archived.
// Accepted, and benign in the direction that matters: those refs are a
// self-consistent pause-time image — the same bytes the archive tarball holds —
// so the worst case is CAS chunks kept alive for a box that will next start from
// its archive. The alternative, refusing to publish, is what produced the
// "cannot be live-migrated off this host" state above.
// sandbox.delete is different and IS handled: removeSandboxLocalArtifacts (main.go)
// unlinks snap-upload/<id> too, and the upload's open FDs finish reading what
// they had.
func snapUploadStagingDir(sandboxID string) string {
	return filepath.Join(dataRoot, "snap-upload", sandboxID)
}

// stageSnapForUpload reflink-clones everything uploadVMDirToS3 reads —
// rootfs.ext4 plus the whole stop-snap/ dir (memory-ranges and the sidecar
// trio) — into a tree shaped exactly like the jaildir, so the uploader can be
// pointed at it unchanged.
//
// EVERY file it reads is cloned, not just the rootfs. A /start rewrites
// stop-snap/config.json in place (rewriteSnapConfigForRestore), and the
// disk-only branch renames rootfs.ext4 out from under it entirely; a half-stable
// tree is no guarantee at all, and the next person to add a file to
// sidecarFileNames should not have to rediscover that.
//
// The returned cleanup MUST run on every exit path. A clone shares its extents
// at birth but diverges block by block as the live rootfs is written, so one
// left behind is a slow, invisible ratchet on a host whose ENOSPC hardening we
// have already paid for twice.
//
// THIS RUNS INSIDE sandbox.stop's DEADLINE, which is why the control plane sizes
// that deadline per row: apps/api/src/hostCommandPolicy.ts adds a clone budget
// derived from sandboxes.disk_gb on top of the prefault budget and the work
// slack. Change what is cloned here — or clone something outside a stop — and
// that budget has to move with it; hostCommandPolicy.stopVisibility.test.ts
// reads this file and fails if the clone stops being taken inside the stop.
func stageSnapForUpload(sandboxID, jailDir string) (string, func(), error) {
	staging := snapUploadStagingDir(sandboxID)
	cleanup := func() {
		if err := os.RemoveAll(staging); err != nil {
			log.Printf("[host-agent] sandbox %s: snap-upload staging %s NOT reclaimed: %v", sandboxID, staging, err)
		}
	}
	// Anything already here is the corpse of an upload whose agent was killed
	// mid-flight (a deploy host-roll SIGKILLs them). Nothing is reading it: our
	// caller holds this sandbox's snapUploadLock, so no other upload for this id
	// can be in flight.
	if err := os.RemoveAll(staging); err != nil {
		return "", nil, fmt.Errorf("clear stale staging: %w", err)
	}
	if err := os.MkdirAll(staging, 0o755); err != nil {
		return "", nil, fmt.Errorf("mkdir staging: %w", err)
	}
	// cloneGate rather than a gate of its own: this is the same O(extents) rootfs
	// reflink the spawn path already bounds at 4 concurrent, and clone cost is
	// driven by CONCURRENT I/O (1612→5218 ms as concurrency rose 1→4 on prod
	// 2026-08-10 — an extent-count model was proposed for the variance and
	// falsified by its own data).
	//
	// BACKGROUND, and that word is load-bearing. Stops fan out with no per-cycle
	// cap (enforceIdleStop's UPDATE ... RETURNING has no LIMIT), so four of them
	// arriving together could hold every slot for tens of seconds each while a
	// user's sandbox.create waited on a flat 180 s deadline. heavyOpsGate was
	// given this same cap/bgCap shape two days earlier for exactly that failure —
	// background warms took creates from p50 12.1 s to p50 248.7 s — and states
	// the rule as an invariant: BACKGROUND WORK MAY NEVER HOLD EVERY SLOT.
	//
	// The cost of that choice is real and is accepted: queueing here is spent
	// inside sandbox.stop's visibility deadline, and queue depth is not a
	// property of the row being stopped, so no per-row budget can price it. It
	// is the cheaper side of the trade — see cloneGate in buildio.go for what
	// blowing that deadline actually does (a spurious 'failed' command and a row
	// that converges to 'stopped', not a failed-start and not a delete).
	//
	// Released by DEFER, not after the timing line: #585 nearly shipped a version
	// that leaked a slot on the failure path, and four such failures throttle
	// every clone on the host to zero — strictly worse than having no gate.
	cloneGate.acquire(true)
	defer cloneGate.release(true)
	t0 := time.Now()
	out, err := exec.Command("cp", "--reflink=always", "-r",
		filepath.Join(jailDir, "rootfs.ext4"),
		filepath.Join(jailDir, "stop-snap"),
		staging).CombinedOutput()
	if err != nil {
		cleanup()
		return "", nil, fmt.Errorf("reflink snap for upload (data root must be reflink-capable, XFS reflink=1): %w: %s",
			err, strings.TrimSpace(string(out)))
	}
	log.Printf("[host-agent] sandbox %s snap staged for upload in %dms (clone=%s)", sandboxID, time.Since(t0).Milliseconds(), staging)
	return staging, cleanup, nil
}

// sweepSnapUploadStaging reclaims every staging clone at agent startup.
//
// A blanket RemoveAll is safe HERE and nowhere else: it runs before the poll
// loop, so this process has no upload in flight by construction and everything
// under snap-upload/ belongs to an agent that is already dead. Left alone those
// clones diverge from the live rootfs block by block and quietly consume disk —
// the same shape as the 167 GB of stranded archive tarballs that nothing swept
// for six days (archiveStagingSweep).
func sweepSnapUploadStaging() {
	base := filepath.Join(dataRoot, "snap-upload")
	entries, err := os.ReadDir(base)
	if err != nil || len(entries) == 0 {
		return
	}
	if err := os.RemoveAll(base); err != nil {
		log.Printf("[host-agent] snap-upload staging sweep failed: %v", err)
		return
	}
	log.Printf("[host-agent] snap-upload staging sweep: reclaimed %d clone(s) stranded by a previous agent", len(entries))
}
