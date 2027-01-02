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
// /start never waits for S3, and there is nothing left for the UPLOAD to tear.
//
// THE CLONE ITSELF STILL HAS TO BE FENCED, which the clone alone does not give
// you and which the first two rounds of this fix asserted away. cp reads the
// LIVE inode for the seconds it runs, and it can sit queued behind cloneGate for
// much longer than that. A /start in that window re-attaches the same rootfs
// read-write, and the clone then captures a post-restart disk paired with
// pause-time RAM — the same torn image, through a smaller hole. Nothing about
// that hole is theoretical: a stop whose clone is starved blows its visibility
// deadline, the reconciler converges the row to 'stopped' while the clone is
// still queued, and the CP dispatches the /start itself. "Small window" is the
// reasoning that minted the manifests operators have already quarantined.
//
// So stageSnapForUpload holds a per-sandbox staging lock from before it queues
// until the clone is on disk, and loadAndResume waits on it (awaitSnapStaging,
// pause.go) before it touches anything. That lock is NOT the upload lock and is
// never held across the upload: a start waits for a clone, never for S3.
//
// AND THAT LOCK IS WHY THE CLONE NO LONGER RUNS INSIDE THE STOP. Taking it
// synchronously inside pauseAndSave made every /stop wait out a reflink it had no
// reason to wait for: prod p50 stop went 1,514 ms → 28,959 ms (max 104,223 ms) at
// the 2026-08-12 13:20-13:31 roll that shipped it, reproduced on all three hosts,
// while start was unchanged. The clone does not have to happen before the STOP
// RETURNS; it has to happen before the GUEST RUNS AGAIN, and the fence above is
// exactly that guarantee, already fencing loadAndResume and sandbox.resize_boot.
// So pauseAndSave now ACQUIRES the fence on its own goroutine and hands the clone
// — and the unlock — to the upload goroutine (stageSnapUnderFence).
//
// THE ACQUIRE MUST STAY ON THE STOP'S GOROUTINE. If the background goroutine took
// the fence itself there would be a window between the stop returning and that
// goroutine being scheduled in which the row is 'stopped', the CP dispatches a
// /start, and awaitSnapStaging finds the lock FREE — the guest runs on the live
// rootfs while cp is about to read it, which is precisely the tear this file
// exists to prevent. Acquire on the caller, release on the worker.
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
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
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
//
// archive and reapDisk are NOT, and the difference is deliberate rather than
// forgotten. Both RemoveAll only vms/<id>, so between them and the end of the
// upload this clone is the sole owner of up to disk_gb of blocks it was sharing.
// That is an over-hold bounded by the goroutine's `defer cleanup()` and its
// 30-minute context, not a leak. Teaching reapDisk to drop snap-upload/<id> as
// well would trade it for something worse: reapDisk cannot see an upload in
// flight (the sandbox-busy hold is already released by then), so it would unlink
// a clone that is being read and turn a working upload into partial refs.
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
// THIS NO LONGER RUNS INSIDE sandbox.stop's DEADLINE. It runs behind the stop,
// under a fence the stop acquired before it returned, so the deadline it has to
// fit inside is the one on whatever WAITS for that fence — sandbox.start, which
// apps/api/src/hostCommandPolicy.ts now sizes per row from sandboxes.disk_gb
// (startVisibilityTimeoutS). Change what is cloned here, or move the clone back
// onto a command's own path, and that budget has to move with it;
// hostCommandPolicy.stopVisibility.test.ts reads this file and pause.go and fails
// if the pairing drifts.
//
// TWO ENTRY POINTS, and the split is deliberate. stageSnapUnderFence is what
// production calls: pauseAndSave takes the fence itself, before it returns, and
// hands it over. stageSnapForUpload is the self-fencing form, and its callers are
// the staging tests — the ones that assert this function's own behaviour (whole
// read set cloned, real FICLONE, background gate class, nothing left behind on
// failure) and have no stop to hold anything for. Keeping it means those tests
// keep testing the shipped code path rather than a rearrangement of it.
func stageSnapForUpload(sandboxID, jailDir string) (string, func(), error) {
	mu := getSnapStagingLock(sandboxID)
	mu.Lock()
	return stageSnapUnderFence(sandboxID, jailDir, mu)
}

// stageSnapUnderFence is the clone itself, with the /start fence ALREADY HELD by
// the caller and released here the instant the clone is on disk (or has failed).
//
// The fence covers the cloneGate wait BELOW as well as the cp, and that is the
// point rather than sloppiness: the guarantee is not "nobody writes while cp
// runs", it is "this clone is taken before the guest runs again". A start let
// through while the clone is merely QUEUED would boot the guest, and the clone
// would then capture a post-restart disk to pair with pause-time RAM — the torn
// image, reached through the gate instead of through the upload.
//
// Released by defer, so the upload the caller starts afterwards runs OUTSIDE it.
// A start waits for a clone; it must never wait for S3. And released on EVERY
// exit path including the error ones — the caller is a background goroutine, so a
// fence leaked here is a sandbox that can never be started again on this host.
func stageSnapUnderFence(sandboxID, jailDir string, mu *sync.Mutex) (string, func(), error) {
	defer mu.Unlock()
	if !rootDiskFree(jailDir) {
		// The disk would not be the one that the memory image belongs to. Nor may
		// this wait for it: a start waits for this fence.
		return "", nil, errors.New("snap-upload staging deferred: a last write of its VM to the root disk is still under way")
	}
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
	// A clone shares its extents at birth and diverges as the guest writes,
	// so inside the data-disk reserve it would spend the room running guests
	// are keeping for exactly those writes (disk_reserve.go).
	if dataDiskInReserve() {
		return "", nil, errors.New("snap-upload staging deferred: data disk inside its reserve")
	}
	if err := os.MkdirAll(staging, chPerVMPrivateDirPerm()); err != nil {
		return "", nil, fmt.Errorf("mkdir staging: %w", err)
	}
	// cloneGate rather than a gate of its own: this is the same O(extents) rootfs
	// reflink the spawn path already bounds at 4 concurrent.
	//
	// IT IS NOT I/O, AND IT HAS NEVER QUEUED HERE. Both halves were measured on
	// prod 2026-08-12 22:30-22:44 while working out why post-#621 sandbox.start had
	// a p50 of 10.3 s, and together they kill the two changes this gate invites:
	//
	//   - EVERY `snap staged for upload` line on all three hosts since the #621
	//     roll reports `queued 0ms` — node-4 n=55, node-1 n=23, node-3 n=13, no
	//     exceptions. cloneGate has not delayed this clone once. So promoting it to
	//     the foreground when a /start is fenced behind it — the obvious fix, and
	//     the first one proposed — is worth exactly 0 ms. Leave it background: that
	//     is what keeps BACKGROUND WORK MAY NEVER HOLD EVERY SLOT true below.
	//   - Sampling the live cp through /proc across a 40 s clone of a 20 GiB
	//     rootfs: state R at every sample, utime 0, and stime 512 → 2,357 ticks
	//     over 20 s of wall clock — 18.5 s of kernel CPU, ~92% of ONE core, with no
	//     user time at all — while rchar stayed frozen at 10,849 bytes and syscr at
	//     16, read_bytes 0, write_bytes 0. FICLONE moves no
	//     data whatsoever. The entire cost is XFS refcount+rmap btree work under
	//     the inode lock, O(extents), on a filesystem built rmapbt=1 (xfs_info,
	//     2026-08-12). The host was at load 3.71 across 48 cores with no CPUQuota
	//     and cgroup nr_throttled=0, so it is not contended for CPU either.
	//
	// That is also why it is not a size curve. The sandbox that pays worst carries
	// 21,028 extents on a 20 GiB rootfs (filefrag), while the 4 GiB memory-ranges
	// cloned in the same cp is ONE extent and costs nothing. Extents, not bytes.
	//
	// SIZED FROM THIS CLONE NOW, NOT FROM THE SPAWN'S. The previous version of
	// this comment cited main.go's six-sandbox spawn experiment — 1612→5218 ms as
	// concurrency rose 1→4, prod 2026-08-10 — as if it described what happens
	// here. It does not, and the gap is not small. Every `snap staged for upload`
	// line the three prod hosts logged over this feature's whole production life
	// (2026-08-12 13:39→17:19, every stop that staged, n=55):
	//
	//   p50 26,354 ms   p90 57,032 ms   p95 66,878 ms   max 102,277 ms
	//
	// The p50 alone is 5.0x the TOP of that quoted range (5,218 ms) and 16x its
	// solo figure; the max is 19.6x the top of it. Joined to
	// sandboxes.disk_gb it is also plainly not a size curve, which is why the
	// budget derived from it is a per-row CEILING and not a prediction:
	//
	//    8 GiB  n= 1        73,097 ms         40 GiB  n= 1        27,663 ms
	//   10 GiB  n= 7  p50    3,471  max  9,840
	//   20 GiB  n=34  p50   25,372  max 66,878
	//   60 GiB  n=12  p50   36,027  max 102,277
	//
	// Those are the cp ALONE: t0 below is taken after the acquire, so not one of
	// them includes queue time. The log line reports both halves for that reason —
	// the queue is the other thing a waiting /start pays, and it was invisible.
	//
	// BACKGROUND, and that word is load-bearing. Stops fan out with no per-cycle
	// cap (enforceIdleStop's UPDATE ... RETURNING has no LIMIT), so four of them
	// arriving together could hold every slot for tens of seconds each while a
	// user's sandbox.create waited on a flat 180 s deadline. heavyOpsGate was
	// given this same cap/bgCap shape two days earlier for exactly that failure —
	// background warms took creates from p50 12.1 s to p50 248.7 s — and states
	// the rule as an invariant: BACKGROUND WORK MAY NEVER HOLD EVERY SLOT.
	//
	// WHO PAYS FOR THE QUEUE, restated because the stop no longer does. Time spent
	// here used to be spent inside sandbox.stop's visibility deadline; the stop now
	// returns before this runs, so an idle stop's clone can queue for as long as
	// the host needs and NOBODY waits. The only waiter left is a /start (or a
	// resize) on this same sandbox arriving before the clone lands — it waits out
	// this queue and this cp through awaitSnapStaging, and the control plane
	// budgets exactly that on sandbox.start (startVisibilityTimeoutS,
	// apps/api/src/hostCommandPolicy.ts). That deadline is the one that must move
	// if this gate's shape does.
	//
	// Released by DEFER, not after the timing line: #585 nearly shipped a version
	// that leaked a slot on the failure path, and four such failures throttle
	// every clone on the host to zero — strictly worse than having no gate.
	//
	// THE MOST EXPENSIVE REFLINK ON THE HOST, measured on ams-3 over the 24 h to
	// 2026-08-14 12:00: n=161, work p50 42,073 ms, p90 125,552 ms, max 490,358 ms
	// — one to two orders of magnitude above a spawn clone's 2-4 s. Which is why
	// it is BACKGROUND on both gates: rule 1 (bgCap < cap) is the only reason a
	// customer's create never queues behind one of these, and the same 24 h shows
	// what happens without a bounded wait — staging clones queued 1,130,260 /
	// 1,254,295 / 1,379,269 ms on cloneGate, 23 minutes for a 42 s operation.
	tq := time.Now()
	cloneGate.acquire(true)
	defer cloneGate.release(true)
	out, rq, workMs, err := runReflink("stop-snap "+sandboxID, true, "cp", "--reflink=always", "-r",
		filepath.Join(jailDir, "rootfs.ext4"),
		filepath.Join(jailDir, "stop-snap"),
		staging)
	// Both queues, not just cloneGate's: a wait hidden from this line is a wait
	// nobody can find.
	queuedMs := time.Since(tq).Milliseconds() - workMs
	if err != nil {
		cleanup()
		if errors.Is(err, errReflinkBusy) {
			return "", nil, err // saturated, not incapable
		}
		return "", nil, fmt.Errorf("reflink snap for upload (data root must be reflink-capable, XFS reflink=1): %w: %s",
			err, strings.TrimSpace(string(out)))
	}
	log.Printf("[host-agent] sandbox %s snap staged for upload in %dms (queued %dms of which %dms on the "+
		"reflink bound, clone=%s)", sandboxID, workMs, queuedMs, rq, staging)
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
