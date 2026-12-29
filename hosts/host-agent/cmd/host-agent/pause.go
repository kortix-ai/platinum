package main

// Pause/resume — the stop/start lifecycle that preserves identity (IP,
// MAC, vsockCID, internal state) across a power cycle.
//
// pauseAndSave: snapshot the running CH to <jailDir>/stop-snap/, kill
// the CH process, free TAP + IP. The rootfs file stays on disk. The
// sandbox row stays in the DB; only state moves to 'stopped'.
//
// loadAndResume: re-reserve the IP slot, recreate the TAP with the
// same name + MAC, then CH --restore from stop-snap. Same IP comes back, same vsock CID,
// same memory state. From the guest's perspective: like a host reboot
// where it kept its disk + identity.
//
// Critical sequence in loadAndResume:
//   1. Reserve IP (was released on pause)
//   2. Recreate TAP — same name + MAC so snapshot's net config matches
//   3. Unlink stale api.sock + vsock.sock (kernel doesn't auto-unlink
//      on process death; new bind() fails EADDRINUSE → CH silent exit
//      → failed-start)
//   4. CH --restore → resume → wait for guest ready

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/rand"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

// errAlreadyStopped: pauseAndSave sentinel for "this sandbox isn't running on
// this host" — not in the vms map AND not recoverable from disk (no live
// api.sock). A STOP on an already-stopped / deleted / never-here box is a
// no-op, not a failure: returning a hard error here spammed cmd_failed +
// 'not running on this host' host_events every time the reconciler auto-stopped
// a drifted (deleted-but-'stopped') row, or a duplicate stop landed. The stop
// handler unwraps this to report state='stopped' (idempotent success). Genuine
// pause failures (snapshot error on a LIVE VM) still return a real error.
var errAlreadyStopped = fmt.Errorf("sandbox not running on this host (already stopped)")

// errStopSuperseded means a stop waited behind an earlier pause/upload and the
// sandbox id now names a different boot generation.  It is neither success for
// the new VM nor failure of the old one: the command handler finalizes it as a
// no-op with no sandbox state payload, so it cannot stop/resurrect the new boot.
var errStopSuperseded = fmt.Errorf("sandbox stop superseded by a newer boot")

// snapUploadLocks: per-sandbox mutex serializing pauseAndSave +
// its spawned S3-upload goroutine. Rapid /stop+/resume cycles
// previously raced: pause N's async uploader was still reading
// stop-snap/memory-ranges when pause N+1's `os.RemoveAll(snapDir)`
// rmkdir'd the dir. The uploader saw half-written bytes; the new
// snap was corrupted. With this mutex held from pause N's first
// fs op through its uploader's completion, pause N+1 blocks at
// its mu.Lock() until pause N's upload finishes (or fails). The
// cost is rapid-cycle latency proportional to upload time — but
// no data corruption, no orphan uploads.
//
// 2026-09-15: that cost is no longer paid. Pause N+1 CANCELS
// pause N's upload (snapUploadCancels, below) and takes the lock
// as it unwinds; see acquireSnapUploadLockForStop for the incident.
//
// Mutex ownership is transferred: pauseAndSave acquires, then
// hands the unlock to the upload goroutine via defer. Production
// hibernation cycles (minutes-to-hours between stops) never
// contend on this mutex.
//
// IT NEVER COVERED /start, AND MUST NOT. A stop and a start are
// different commands running in different goroutines, and only
// pause takes this lock; that is the hole that let a restarted
// guest write underneath the uploader. The uploader now reads a
// reflink clone (stageSnapForUpload), so the lock's remaining
// jobs are both about pause-vs-pause, and both still matter:
//   - the staging clone is per-sandbox, so pause N+1 must not
//     wipe and rebuild it while pause N is uploading from it;
//   - refs must be PUBLISHED in pause order. Two overlapping
//     uploads can finish out of order, and a late postSnapRefs
//     from pause N would leave the CP pointing at the older
//     memory+rootfs pair — self-consistent bytes that silently
//     resume the box a session behind.
//
// Making /start take THIS lock is the obvious-looking fix and is
// the wrong one: it is held for the whole S3 push (30-minute
// deadline), so a start would wait on the network for a box the
// user is sitting in front of. The start fence is a SECOND,
// much shorter lock — snapStagingLocks, below.
var snapUploadLocks sync.Map // sandboxID -> *sync.Mutex

func getSnapUploadLock(sandboxID string) *sync.Mutex {
	mu, _ := snapUploadLocks.LoadOrStore(sandboxID, &sync.Mutex{})
	return mu.(*sync.Mutex)
}

// snapUploadCancels: sandboxID -> the CancelFunc of the upload goroutine that
// currently OWNS that sandbox's snapUploadLock. Registered by the goroutine the
// moment its context exists, removed before it releases the lock.
//
// WHY A NEW STOP CANCELS THE OLD UPLOAD INSTEAD OF WAITING FOR IT. The lock
// above serialises pause N+1 behind pause N's push for two reasons that are
// both about pause N's bytes still being useful. They are not. If a second
// stop has arrived, the sandbox RAN AGAIN in between, so pause N's rootfs+RAM
// pair is a session out of date — exactly the image clearStaleSnapRefs exists
// to keep the CP from pointing at. Finishing that upload buys nothing and
// costs the user the whole push.
//
// Prod 2026-09-15 18:04-18:35 UTC, node-4: S3 PUTs were timing out (30 s each,
// then retried), so pushes that normally take ~3 minutes ran toward their
// 30-minute deadline. Four sandboxes were stopped, resumed by their user two
// minutes later, and stopped again. Every second stop sat at mu.Lock() behind
// the first stop's upload; cloud-hypervisor never even received a pause. The
// control plane's command timed out with no message, was marked failed, was
// re-enqueued every five minutes, and the user's /start answered 409
// "state stopping" for over half an hour. Nothing was wrong with the VM.
//
// So pauseAndSave now cancels the registered upload and takes the lock as it
// unwinds — milliseconds, or one clone if the goroutine is still staging. The
// cancelled push publishes nothing and clears the stale refs, the same as a
// failed one; the next push publishes pause N+1's image. Refs stay in pause
// order because pause N can no longer publish late.
var snapUploadCancels sync.Map // sandboxID -> context.CancelFunc

// ── HOST-WIDE CAP ON CONCURRENT SNAPSHOT PUSHES ─────────────────────────────
//
// Every stop starts its own push and nothing bounded how many ran at once. On
// 2026-09-15 18:4x UTC node-4 had 109 staged pushes in flight against 4 and 1
// on its two siblings: one tenant stop/start-cycling ~40 sandboxes a minute.
// cas.upload bounds in-flight chunk PUTs at 64 per host (hostInflight), so
// 109 pushes were 109 goroutines contending for 64 PUT slots, each chunk
// waiting its turn and then meeting an endpoint whose tail latency had gone
// past the 60 s per-PUT deadline: `PUT prod/chunks/… context deadline
// exceeded`, backups timing out on the same endpoint, and pushes that take
// ~3 min running toward their 30-min deadline — which is what held the
// snapUploadLock the second stops then queued behind.
//
// So pushes now take a slot here before they touch S3. The slot is taken AFTER
// the staging clone (the /start fence is already released by then — a start
// still never waits for S3) and INSIDE the push's own context, so a newer stop
// that cancels this push (snapUploadCancels) also pulls it out of the queue.
// The queue is logged when it is real, per sandbox, so a host that is
// saturated says so in its journal rather than in S3's error rate.
//
// 16: with 64 PUT slots that is four chunks in flight per push, which keeps
// each push moving while capping the fan-out at a quarter of what node-4 had.
// PT_SNAP_PUSH_CONCURRENCY overrides it.
var snapPushSlots = make(chan struct{}, snapPushConcurrency())

func snapPushConcurrency() int {
	if v := os.Getenv("PT_SNAP_PUSH_CONCURRENCY"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return n
		}
		log.Printf("[host-agent] PT_SNAP_PUSH_CONCURRENCY=%q is not a positive integer — using 16", v)
	}
	return 16
}

// acquireSnapPushSlot blocks until a push slot is free or ctx ends. Returns a
// release func, or an error when the context ended first (the push was
// superseded or hit its deadline while queued — nothing was uploaded).
func acquireSnapPushSlot(ctx context.Context, sandboxID string) (func(), error) {
	select {
	case snapPushSlots <- struct{}{}:
		return func() { <-snapPushSlots }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	default:
	}
	t0 := time.Now()
	log.Printf("[host-agent] sandbox %s: snap→S3 queued — all %d push slots busy", sandboxID, cap(snapPushSlots))
	select {
	case snapPushSlots <- struct{}{}:
		log.Printf("[host-agent] sandbox %s: snap→S3 slot acquired after %s", sandboxID, time.Since(t0).Round(time.Millisecond))
		return func() { <-snapPushSlots }, nil
	case <-ctx.Done():
		log.Printf("[host-agent] sandbox %s: snap→S3 left the push queue after %s: %v", sandboxID, time.Since(t0).Round(time.Millisecond), ctx.Err())
		return nil, ctx.Err()
	}
}

// supersedeInFlightSnapUpload cancels the upload that owns this sandbox's
// snapUploadLock, if one is registered. Returns whether there was one.
func supersedeInFlightSnapUpload(sandboxID string) bool {
	c, ok := snapUploadCancels.Load(sandboxID)
	if !ok {
		return false
	}
	c.(context.CancelFunc)()
	return true
}

// snapUploadCauses: sandboxID -> the CancelCauseFunc under the same push's
// context, so a canceller can say why. Registered and removed with
// snapUploadCancels. A newer stop still cancels through snapUploadCancels and
// reads as superseded; only a delete names a cause (cancelSnapUploadForDelete).
var snapUploadCauses sync.Map // sandboxID -> context.CancelCauseFunc

// errSnapSandboxDeleted is the cause sandbox.delete cancels a push with.
var errSnapSandboxDeleted = errors.New("the sandbox was deleted")

// cancelSnapUploadForDelete stops the stop-snapshot push of a sandbox being
// deleted. Returns whether a push was running.
//
// The delete removes the push's staging clone under it
// (removeSandboxLocalArtifacts), so the push can only end badly: it went on
// reading and uploading the rest of the image for a sandbox that no longer
// exists, then logged "snap→S3 failed … resume sidecar incomplete: included 0
// of 3 required files" and posted a snap-ref clear for a tombstoned row. Prod
// 2026-11-29 12:47: five create→stop→start→delete probes, about 1.5 s each, did
// exactly that on node-4, node-6 and node-7. Cancelled first, the push ends as
// abandoned, publishes nothing and posts nothing. The row's previous
// snap-refs stay as they were, which is what the purge reads.
func cancelSnapUploadForDelete(sandboxID string) bool {
	c, ok := snapUploadCauses.Load(sandboxID)
	if !ok {
		return false
	}
	c.(context.CancelCauseFunc)(errSnapSandboxDeleted)
	return true
}

// snapUploadDeleted reports whether ctx was cancelled by a delete.
func snapUploadDeleted(ctx context.Context) bool {
	return errors.Is(context.Cause(ctx), errSnapSandboxDeleted)
}

// stopLockWait bounds how long a stop waits for the previous upload to yield
// after being cancelled. Long enough for a staging clone that cannot be
// interrupted (p95 67 s, max 102 s measured in snapupload_stage.go), short
// enough to fail before the control plane's own ~5-minute command visibility
// window — because THAT failure is silent. A var so a test can shrink it.
var stopLockWait = 150 * time.Second

// acquireSnapUploadLockForStop takes the sandbox's upload lock on behalf of a
// stop: free → at once; held by an in-flight upload → cancel it and wait for it
// to unwind; not yielded within stopLockWait → a NAMED error, so the command
// fails with "still running" and the row goes back to running instead of
// sitting in 'stopping' until a visibility timeout nobody can read.
//
// A sync.Mutex cannot be waited on with a deadline, so a helper goroutine takes
// it and the two sides race on one atomic: 1 = handed to the caller, 2 = the
// caller gave up. Whoever loses that race is the one that must not hold the
// lock, and the helper releases it itself if it arrives late — otherwise a
// timed-out stop would leave the lock held forever, and THAT sandbox could never
// be stopped again on this host.
func acquireSnapUploadLockForStop(sandboxID string, mu *sync.Mutex) error {
	if mu.TryLock() {
		return nil
	}
	superseded := supersedeInFlightSnapUpload(sandboxID)
	if superseded {
		log.Printf("[host-agent] sandbox %s: the previous stop's snapshot upload is still in flight — "+
			"cancelled; this stop supersedes it (its image is a session out of date)", sandboxID)
	} else {
		log.Printf("[host-agent] sandbox %s: waiting for the previous stop to release the upload lock "+
			"(no upload registered yet — it is staging its clone or already unwinding)", sandboxID)
	}
	t0 := time.Now()
	var state atomic.Int32 // 0 undecided, 1 handed to the caller, 2 caller gave up
	acquired := make(chan struct{})
	go func() {
		mu.Lock()
		if state.CompareAndSwap(0, 1) {
			close(acquired)
			return
		}
		mu.Unlock() // the stop already failed; nobody else will release this
	}()
	select {
	case <-acquired:
		log.Printf("[host-agent] sandbox %s: upload lock acquired after %s", sandboxID, time.Since(t0).Round(time.Millisecond))
		return nil
	case <-time.After(stopLockWait):
		if state.CompareAndSwap(0, 2) {
			return fmt.Errorf("stop blocked for %s behind this sandbox's previous snapshot upload, which did not "+
				"yield (cancelled=%v); the sandbox is still running — retry the stop", stopLockWait.Round(time.Second), superseded)
		}
		<-acquired // the lock arrived on the deadline; it is ours
		return nil
	}
}

func validateStopOwnershipAfterWait(sandboxID string, expected *vmEntry) error {
	vmsMu.Lock()
	current := vms[sandboxID]
	stillOurs := current == expected && current != nil && current.epoch == expected.epoch
	vmsMu.Unlock()
	if stillOurs {
		return nil
	}
	if current == nil {
		if vmRunsUntracked(sandboxID) {
			return fmt.Errorf("sandbox %s: the command this one waited for has not ended the VM; this host goes on ending it", sandboxID)
		}
		return fmt.Errorf("%w: %s stop completed while this command waited", errAlreadyStopped, sandboxID)
	}
	return fmt.Errorf("%w: %s", errStopSuperseded, sandboxID)
}

// snapStagingLocks: the /start fence, and the other half of the
// stop-snapshot fix. Held ONLY while a staging clone for this
// sandbox is being taken — never across its upload.
//
// WHY A CLONE ALONE IS NOT ENOUGH. Once the uploader reads an
// immutable clone, a /start during the UPLOAD is harmless, which
// is what buys the 30-minute push its freedom. But cp is reading
// the LIVE inode for the seconds it runs, and it can sit queued
// behind cloneGate for much longer than that. A /start that lands
// in that window re-attaches the same rootfs read-write and the
// clone then captures a post-restart disk paired with pause-time
// RAM: the same torn image, through a smaller hole. That hole is
// reachable in practice — a stop that blows its visibility
// deadline (a starved background clone does exactly that) has its
// row converged to 'stopped' by the reconciler while the clone is
// still queued, and the CP then dispatches the /start itself.
// "Small window" is the argument that produced the torn manifests
// operators have already quarantined, so it is closed rather than
// argued about.
//
// SCOPE IS THE WHOLE POINT. Staging takes this before it queues
// for cloneGate and releases it the moment the clone is on disk;
// the upload runs outside it. So a start waits for a clone
// (seconds, plus whatever queue a create burst imposes) and never
// for S3.
//
// OWNERSHIP IS TRANSFERRED, exactly like snapUploadLocks above and
// for a sharper reason. pauseAndSave LOCKS this on its own
// goroutine and the background stager UNLOCKS it, because the
// clone is what the stop no longer waits for. Any arrangement
// where the goroutine also takes the lock leaves a window — stop
// returns, row goes 'stopped', CP dispatches /start, fence still
// free — and that window is the corruption, not a race that
// merely makes it likelier. Go permits the hand-off; the tests
// pin it.
//
// IT IS ALSO THE SNAPSHOT LIFECYCLE LOCK (lockSnapLifecycle,
// stop_snapshot_restore.go), and there it is a HOLD, not a
// barrier. sandbox.start takes it before choosing between the
// local pair and the authoritative generation and keeps it through
// the fetch, the journaled publication and CH's restore, then
// releases it as soon as the guest is restored, before the CA sync.
// Cleanup that could remove the files CH is
// about to open (sandbox.delete, stop-snap eviction, delete_dir,
// archive, transfer, the restore candidate sweep) takes the same
// lock, so none of it can enter between publication and CH
// readiness. The post-resume steps are covered by the start's
// in-flight hold instead: every one of those actors refuses a
// sandbox with a command in flight (sandboxBusy /
// sandboxBusyElsewhere). A start queued behind a stop's clone
// waits for the clone, as before; a start never waits for S3.
//
// LOCK ORDER, for anyone adding another: pause takes
// snapUploadLocks then snapStagingLocks (the upload goroutine
// likewise holds its upload lock and briefly takes the lifecycle
// lock to write the incarnation marker); a download holds the
// lifecycle lock then heavyOpsGate, never the reverse, and releases
// the gate before publication re-enters the lifecycle lock.
// Eviction try-locks the upload lock before the lifecycle lock;
// sandbox.delete never takes the upload lock. Nothing takes them
// the other way round.
var snapStagingLocks sync.Map // sandboxID -> *sync.Mutex

func getSnapStagingLock(sandboxID string) *sync.Mutex {
	mu, _ := snapStagingLocks.LoadOrStore(sandboxID, &sync.Mutex{})
	return mu.(*sync.Mutex)
}

// awaitSnapStaging blocks until no stop-snapshot staging clone is in flight for
// this sandbox, then returns: the barrier half of the fence, which is what the
// clone ordering needs (the clone happens-before the guest runs again).
// Production starts no longer call it: they take the same lock as a hold
// through lockSnapLifecycle (see snapStagingLocks above), which subsumes the
// barrier. It stays as the smallest statement of the fence, and the staging
// tests drive it to prove a queued clone already holds the lock.
//
// The wait is logged when it is real, and it is no longer an anomaly: since the
// staging clone moved off the stop path, a start dispatched shortly after its own
// stop legitimately arrives mid-capture and pays here what the stop used to pay
// for everyone. That is the whole trade — one waiting start instead of every stop
// — so the line has to be in the journal, or the latency has simply moved
// somewhere nobody can see it.
//
// NO TIMEOUT, deliberately. A cp wedged in D-state on a degraded mount would
// wedge this start with it (the CP then reaps it as failed-start), and that is
// the right outcome: the file cp cannot read is the rootfs the start would boot
// from. A bounded wait would just hand the guest that same disk and mint the
// torn snapshot anyway.
//
// AND THERE IS NO PARTIAL-PROGRESS POINT TO WAIT ON INSTEAD, which is the fast
// path anyone measuring this will reach for. `cp --reflink=always` issues ONE
// ioctl(FICLONE) for the whole rootfs; it is not a streaming copy with a byte
// position a start could chase. Confirmed on prod 2026-08-12 rather than assumed:
// sampled through /proc across a 40 s clone, the process sat in state R with
// rchar pinned at 10,849 bytes, syscr 16, read_bytes 0 and write_bytes 0 from
// first sample to last — it never leaves the syscall and never moves a byte, so
// there is no moment before "done" at which the rootfs is safe to hand over.
// What the wait costs is therefore fixed by the file's extent count, not by
// anything this process schedules (see stageSnapUnderFence for the budget).
func awaitSnapStaging(sandboxID string) {
	mu := getSnapStagingLock(sandboxID)
	t0 := time.Now()
	mu.Lock()
	mu.Unlock()
	if d := time.Since(t0); d > time.Second {
		log.Printf("[host-agent] resume %s waited %dms for this sandbox's stop-snapshot clone to finish "+
			"(a /start arrived while the stop was still capturing) — it did NOT wait for the S3 upload", sandboxID, d.Milliseconds())
	}
}

// ondemandMarkerPath is the on-disk restore-provenance marker. loadAndResume
// touches it when it starts a CH session via --restore
// memory_restore_mode=ondemand; it is removed on every teardown path that
// resets memory provenance (disk-only resume = cold boot, and both stop
// flavors — once the VM is down there is no session to be provenant about).
// Mirrors the warm-fork clones' `snap/` dir marker pattern, and exists for
// the same reason: pauseAndSave must know, ACROSS host-agent restarts,
// whether this VM's RAM may be only partially resident.
func ondemandMarkerPath(jailDir string) string {
	return filepath.Join(jailDir, "resumed-ondemand")
}

// chHasPrefaultLog reports whether the installed cloud-hypervisor binary
// carries the background-prefault commit (upstream 6ef9b586158e): its
// "UFFD handler: prefault done in …" format string lives in .rodata, so a
// byte-scan of the binary is a reliable capability probe. launchCH execs
// chBinary directly (cgroup.go), so this is the exact binary that runs.
//
// Why probe at all: on an UNPATCHED CH the prefault-done marker can NEVER
// appear, so waiting for it would stall every gated stop for the full
// timeout (240 s) before degrading. Probing once per process turns that
// into an instant disk-only degrade — stop latency stays ~1 s.
var chHasPrefaultLog = sync.OnceValue(func() bool {
	data, err := os.ReadFile(chBinary)
	has := err == nil && strings.Contains(string(data), "prefault done")
	log.Printf("[host-agent] CH capability probe: background-prefault=%v (%s)", has, chBinary)
	return has
})

// chHasHoleAwarePrefault reports whether the installed cloud-hypervisor skips
// snapshot holes during the background prefault (infra/ch/patches/0004, #654).
// Same byte-scan as chHasPrefaultLog, on a string only that patch carries.
//
// CH is built once at host install and deploy-hosts never replaces it, so a
// host installed before a CH patch keeps running without it. Without 0004 the
// prefault copies every page of guest RAM, holes included, so each resumed VM
// ends fully resident: prod node-4 (installed 2026-08-03) held 283 GiB for 48
// VMs against node-5's 41 GiB for 26. Under that pressure the prefault misses
// its budget and the snapshot-safety gate discards guest RAM on stop
// (2026-09-23, five sandboxes). Nothing reported the missing patch.
var chHasHoleAwarePrefault = sync.OnceValue(func() bool {
	data, err := os.ReadFile(chBinary)
	return err == nil && strings.Contains(string(data), "no SEEK_HOLE")
})

// reportCHCapabilities logs the installed hypervisor's prefault capabilities
// once per agent start and alerts when the hole-aware prefault is missing, so a
// host left on an old CH is flagged on its first boot, not after a user loses
// RAM. An unpatched CH (no prefault marker at all) has its own alert in
// reportPrefaultRAMLoss.
func reportCHCapabilities() {
	prefault, holeAware := chHasPrefaultLog(), chHasHoleAwarePrefault()
	log.Printf("[host-agent] CH capability probe: hole-aware-prefault=%v (%s)", holeAware, chBinary)
	if prefault && !holeAware {
		captureErr(fmt.Errorf("cloud-hypervisor at %s lacks the hole-aware prefault (infra/ch/patches/0004): every resumed VM on this host becomes fully resident, and under memory pressure stops discard guest RAM — reinstall the patched CH", chBinary),
			"ch-capability", map[string]string{"host": hostID, "ch": chBinary, "cause": "no-hole-aware-prefault"})
	}
	// See uffd_livelock.go: a hole-aware CH that closes its userfaultfd with holes
	// still registered wedges a VMM for good on kernels without fe4cdc2c4e24.
	rel := hostKernelRelease()
	if why := uffdLivelockExposure(holeAware, chHasUffdUnregister(), rel); why != "" {
		log.Printf("[host-agent] CH capability probe: UFFD-close livelock exposure: %s", why)
		captureErr(fmt.Errorf("cloud-hypervisor at %s can wedge a VMM for good: %s; a resume whose prefault ends while KVM's async page-fault worker touches a snapshot hole livelocks (VMM stuck in exit_mm, one kworker at 100%% CPU until reboot) — reinstall CH with infra/ch/patches/0005 or move the host to Ubuntu >= 6.8.0-98", chBinary, why),
			"ch-capability", map[string]string{"host": hostID, "ch": chBinary, "cause": "uffd-close-livelock", "kernel": rel})
	}
}

// prefaultWaitBudget is how long the snapshot-safety gate waits for CH's UFFD
// background prefault to confirm before giving up and degrading to a disk-only
// stop (which throws the guest's RAM away — see the gate in pauseAndSave).
//
// It used to be a flat 240 s, which is not a budget for a memory size; it is a
// budget for ONE memory size. Prefault drains the snapshot's memory image page by
// page through UFFDIO_COPY while the vCPUs run, and that rate is far below raw
// disk: the numbers this gate was written against are 768 MiB in ~3-8 s and 8 GiB
// in ~60-120 s — call it 70-140 MB/s — on hosts that sustain 300-400 MB/s of
// sequential read (1.9 GB/s is burst only). Extrapolate to the largest size the
// control plane will accept (ramMb maxes at 32768, apps/api/src/api/sandboxes.ts)
// and 32 GiB of guest RAM needs 245-490 s. The flat 240 s sat BELOW even the
// optimistic figure, so a 32 GiB box lost its RAM on every stop that followed a
// resume, and a 16 GiB box (123-245 s) lost it about half the time — silently,
// with the stop reporting success.
//
// So: a floor plus an allowance per GiB. 30 s/GiB is a floor rate of ~34 MB/s,
// 2-4x slack under the measured range, because what is being tolerated is a host
// that is also serving other guests' I/O — eight concurrent 8 GiB prefaults share
// one disk. The 45 s floor covers pt-base-class boxes whose entire image is
// smaller than a second of disk, and shrinks their worst case from 240 s to 67 s:
// on those, the budget expiring means CH is stuck, and finding that out four
// times faster is the whole benefit.
//
//	768 MiB → 67 s     8 GiB → 285 s     16 GiB → 525 s     32 GiB → 900 s (cap)
//
// THE CEILING IS COUPLED TO THE CONTROL PLANE and must not be raised from here
// alone. sandbox.stop used to carry a flat visibility_timeout_s=120, so any wait
// longer than that got the command reaped as "in_progress past
// visibility_timeout, host-agent crash?" while the host was still working; the
// host's real completion then landed on a finished row and was dropped as a
// duplicate; and because the guest is still ALIVE during this wait, the
// stuck-transition sweep pinged it, saw 'alive', and enqueued a SECOND
// sandbox.stop on top of the first.
//
// The control plane now derives that deadline per row from sandboxes.ram_mb
// (apps/api/src/hostCommandPolicy.ts, prefaultAwareVisibilityS) using this exact
// formula plus a work-slack margin. The invariant is:
//
//	CP visibility_timeout_s  >  the budget computed here, for every ramMb
//
// That invariant is held by CONSTRUCTION, not by documentation.
// PT_PREFAULT_WAIT_MAX_S can only ever LOWER the ceiling — lowering is safe, the
// host simply gives up sooner than the CP is willing to wait — and a value above
// prefaultCeilingMax is clamped with a log line rather than honoured, because the
// CP computes its deadline from the compiled-in ceiling and cannot learn a value
// set only in this process's environment. A CP-side test reads this function and
// fails if the constants below drift out of sync with it.
//
// ramMb <= 0 means the size is unknown (a vmEntry rebuilt by recovery from a
// stop-meta that predates the cpu/ram fields). Unknown gets the CEILING, never
// the floor: guessing small is the guess that discards RAM.

// prefaultCeilingMax is the longest this gate may EVER wait, and it is a shared
// constant with the control plane rather than a local tuning choice: apps/api's
// PREFAULT_HOST_CEILING_S is the same number, and hostCommandPolicy.stopVisibility
// .test.ts reads this file to fail if the two drift. PT_PREFAULT_WAIT_MAX_S can
// lower it and cannot raise it — see prefaultWaitBudget.
const prefaultCeilingMax = 900 * time.Second

func prefaultWaitBudget(ramMb int) time.Duration {
	ceiling := prefaultCeilingMax
	if v := os.Getenv("PT_PREFAULT_WAIT_MAX_S"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			ceiling = time.Duration(n) * time.Second
		}
	}
	// CLAMPED, not merely documented. The control plane derives its stop deadline
	// from prefaultCeilingMax compiled in at BOTH ends and has no way to learn a
	// value that exists only in this process's environment, so a ceiling above it
	// would put the host back outside the CP's patience — which is precisely the
	// reap-as-crash / drop-completion / double-stop bug this budget was introduced
	// to close. An operator turning a knob must not be able to reintroduce a
	// data-loss bug, so the knob is one-directional: it can lower the ceiling
	// (always safe — the host just gives up before the CP would) and cannot raise
	// it. Raising the real ceiling means changing prefaultCeilingMax here AND
	// PREFAULT_HOST_CEILING_S in apps/api/src/hostCommandPolicy.ts, which the
	// drift test holds together.
	if ceiling > prefaultCeilingMax {
		log.Printf("[host-agent] PT_PREFAULT_WAIT_MAX_S=%s exceeds the %s ceiling the control plane compiles in — clamping to %s (raising it would make the CP reap a healthy stop as a host crash)",
			os.Getenv("PT_PREFAULT_WAIT_MAX_S"), prefaultCeilingMax, prefaultCeilingMax)
		ceiling = prefaultCeilingMax
	}
	if ramMb <= 0 {
		return ceiling
	}
	d := 45*time.Second + time.Duration(ramMb)*30*time.Second/1024
	if d > ceiling {
		d = ceiling
	}
	return d
}

// ramMbFromStopMeta recovers the guest's memory size from the PRIOR stop-meta.
// A vmEntry rebuilt by recovery can carry ramMb 0 (older entryFromDisk didn't
// parse it out of CH info), and the prefault budget is a function of exactly that
// number — the same fallback stopDiskOnly already does for the cgroup spec.
func ramMbFromStopMeta(jailDir string) int {
	b, err := os.ReadFile(filepath.Join(jailDir, "stop-snap", "stop-meta.json"))
	if err != nil {
		return 0
	}
	var prev stopSnapMeta
	if json.Unmarshal(b, &prev) != nil {
		return 0
	}
	return prev.RamMb
}

// prefaultUnpatchedOnce keeps the unpatched-CH report to one per process. That
// condition is a property of the installed binary rather than of any sandbox: it
// is true for every stop until someone replaces cloud-hypervisor, and an alert
// that fires on every stop is an alert an operator mutes.
var prefaultUnpatchedOnce sync.Once

// reportPrefaultRAMLoss makes the RAM discard VISIBLE somewhere other than this
// host's journal.
//
// This is the half the gate never had. stopDiskOnly logs, and its `reason` string
// goes nowhere else: pauseAndSave returns only an error, the sandbox.stop handler
// reports state='stopped' with no errorMessage on the success path, and the one
// call that does reach the control plane — postSnapRefsCleared — nulls pointer
// columns and carries no reason at all, so a stop that threw the guest's RAM away
// is indistinguishable in the database from a warm fork's routine disk-only stop.
// What the user sees is a clean stop followed by a start where every process in
// the guest is gone; nothing anywhere said why.
//
// captureErr is the surface that exists TODAY and needs no control-plane change:
// the same error tracker the agent already reports CH deaths and cgroup
// degradation through. It is deliberately NOT wired into stopDiskOnly generally —
// warm forks take that path by design on every stop and would drown the signal.
//
// A CP-VISIBLE record is still owed and cannot be written from here: host_events
// is inserted control-plane-side and the host-agent has no ingest endpoint for
// it, so surfacing this on the sandbox row or the incident timeline needs an
// apps/api change to go with it.
func reportPrefaultRAMLoss(sandboxID string, ramMb int, budget, waited time.Duration, capable bool) {
	if !capable {
		log.Printf("[host-agent] sandbox %s: DATA LOSS — guest RAM discarded on stop. %s carries no background-prefault marker, so an ondemand restore can NEVER be confirmed complete: every stop of a resumed sandbox on this host discards its memory and cold-boots on the next start.",
			sandboxID, chBinary)
		prefaultUnpatchedOnce.Do(func() {
			captureErr(fmt.Errorf("cloud-hypervisor at %s has no background-prefault marker: every stop of a resumed sandbox on this host discards guest RAM", chBinary),
				"prefault-gate", map[string]string{"host": hostID, "ch": chBinary, "cause": "unpatched-ch"})
		})
		// The alert de-dupes, the per-sandbox record does NOT. The operator only
		// needs telling once that this host's CH is unpatched, but each sandbox
		// that lost its RAM is a separate thing that happened to a separate user,
		// and the one asking "why did my processes die?" is asking about their own
		// box — so every occurrence gets its own event on its own timeline.
		if perr := postPrefaultRAMDiscarded(sandboxID, ramMb, 0, 0, "unpatched-ch"); perr != nil {
			log.Printf("[host-agent] sandbox %s: could not report the discarded guest RAM: %v", sandboxID, perr)
		}
		return
	}
	log.Printf("[host-agent] sandbox %s: DATA LOSS — guest RAM discarded on stop. UFFD prefault unconfirmed after %s (budget %s for %d MB of guest RAM); the next start cold-boots and every process in the guest is gone.",
		sandboxID, waited.Round(time.Second), budget, ramMb)
	captureErr(fmt.Errorf("UFFD prefault unconfirmed after %s (budget %s, ram=%d MB) — guest RAM discarded, sandbox %s will cold-boot",
		waited.Round(time.Second), budget, ramMb, sandboxID),
		"prefault-gate", map[string]string{
			"host":    hostID,
			"sandbox": sandboxID,
			"ram_mb":  strconv.Itoa(ramMb),
			"budget":  budget.String(),
			"cause":   "prefault-timeout",
		})
	// captureErr reaches the operator; this reaches the sandbox's own timeline,
	// which is the only surface the person whose processes just vanished can see.
	if perr := postPrefaultRAMDiscarded(sandboxID, ramMb, int(budget.Seconds()), int(waited.Seconds()), "prefault-timeout"); perr != nil {
		log.Printf("[host-agent] sandbox %s: could not report the discarded guest RAM: %v", sandboxID, perr)
	}
}

type stopSnapMeta struct {
	IP     string `json:"ip"`
	Mac    string `json:"mac"`
	Tap    string `json:"tap"`
	Rootfs string `json:"rootfs"`
	// Cpu + RamMb persisted at pause time so loadAndResume can recreate
	// the per-VM cgroup scope with the right caps. Older meta.json files
	// without these fields fall back to no-per-VM-cgroup launch.
	Cpu   int `json:"cpu,omitempty"`
	RamMb int `json:"ram_mb,omitempty"`
	// CpuMax: a burst VM's vCPU threads above Cpu, its charge (cpu_burst.go), so
	// a memory resume or clone is weighted and capped as the VM it was. Absent
	// for every other VM, and in a meta written before it: capped at Cpu.
	CpuMax int `json:"cpu_max,omitempty"`
	// Gpus: how many GPUs the VM had. Always with DiskOnly; the cold boot of
	// the next start claims as many again, not necessarily the same ones.
	Gpus int `json:"gpus,omitempty"`
	// Cid: the box's assigned vsock CID, persisted so a DISK-ONLY resume can
	// cold-boot at the SAME cid — a stable, ≤7-digit tap name that fits the
	// 15-char IFNAMSIZ. Older meta without it falls back to a bounded random cid.
	Cid uint32 `json:"cid,omitempty"`
	// DiskOnly: no memory image was saved — resume must cold-boot the kept
	// rootfs instead of CH-restoring. Set for restore_clone-origin VMs
	// (warm forks): CH v52 cannot reliably RE-snapshot a UFFD-ondemand-
	// restored VM — the resulting stop-snap either hangs on restore
	// ("guest not ready post-resume") or resumes with corrupted memory
	// (files written before the stop missing). Verified live 2026-06-10,
	// 3/3 fork resnaps broken, cold-boot VMs' resnaps fine. Disk-only
	// trades process state (opencode restarts, ~2.5s boot) for data
	// correctness until the CH-side resnap fix ships.
	DiskOnly bool `json:"disk_only,omitempty"`
	// FsFrozen: the guest's root filesystem was frozen (fs_freeze) across the
	// memory snapshot, so the image holds no in-flight block I/O. The resume
	// thaws it. See stop_quiesce.go.
	FsFrozen bool `json:"fs_frozen,omitempty"`
}

// chRemoteCtx runs `ch-remote --api-socket <apiSock> <args...>` bounded by
// timeout. ch-remote talks to CH over its API socket and CombinedOutput()
// blocks until the process exits, so a wedged VMM makes it hang forever — which
// would hang the calling lifecycle handler (the class of bug that stranded a
// sandbox 'stopping' ~11h; see pauseAndSave). The context kill guarantees the
// handler always returns; a DeadlineExceeded is surfaced as a distinct
// "(VMM wedged)" error so callers can fail fast instead of falling through.
// The VMM thread answers no API request until --restore finishes, and on a
// loaded host that restore can run many times its usual ~200 ms (prod node-4,
// 2026-09-23: load 70, still creating vCPUs at 9.7 s). A fixed deadline killed
// such VMs mid-restore, after their memory image was already consumed, so the
// retry cold-booted and lost the guest's RAM. CH logs every restore step at
// -v, so ch.log growth separates a slow restore from a stuck one.
const (
	chAPIReadyStallWindow = 10 * time.Second // no ch.log growth for this long = stuck
	chAPIReadyMax         = 60 * time.Second // hard cap even while CH keeps logging
)

// chAPIReadyGiveUp says why the wait should stop, or "" to keep waiting.
func chAPIReadyGiveUp(elapsed, sinceProgress time.Duration) string {
	if elapsed >= chAPIReadyMax {
		return fmt.Sprintf("no API after %s", elapsed.Round(time.Millisecond))
	}
	if sinceProgress >= chAPIReadyStallWindow {
		return fmt.Sprintf("no restore progress in ch.log for %s, %s elapsed", sinceProgress.Round(time.Millisecond), elapsed.Round(time.Millisecond))
	}
	return ""
}

func waitCHAPIReady(sandboxID, apiSock, chLogPath string, chPid int) error {
	logSize := func() int64 {
		if info, err := os.Stat(chLogPath); err == nil {
			return info.Size()
		}
		return -1
	}
	start := time.Now()
	lastProgress, lastSize := start, logSize()
	for {
		if _, err := chAPIRequest(apiSock, 3*time.Second, http.MethodGet, "vmm.ping"); err == nil {
			if elapsed := time.Since(start); elapsed > chAPIReadyStallWindow {
				log.Printf("[host-agent] resume %s: hypervisor API answered after a slow restore (%s)", sandboxID, elapsed.Round(time.Millisecond))
			}
			return nil
		}
		now := time.Now()
		if size := logSize(); size != lastSize {
			lastSize, lastProgress = size, now
		}
		if syscall.Kill(chPid, 0) == syscall.ESRCH {
			return fmt.Errorf("ch api.sock never reached pingable state (cloud-hypervisor exited after %s)", now.Sub(start).Round(time.Millisecond))
		}
		if why := chAPIReadyGiveUp(now.Sub(start), now.Sub(lastProgress)); why != "" {
			return fmt.Errorf("ch api.sock never reached pingable state (%s)", why)
		}
		time.Sleep(chAPIPollDelay(now.Sub(start)))
	}
}

func chRemoteCtx(apiSock string, timeout time.Duration, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, "ch-remote",
		append([]string{"--api-socket", apiSock}, args...)...).CombinedOutput()
	if ctx.Err() == context.DeadlineExceeded {
		return out, fmt.Errorf("ch-remote %s timed out after %s (VMM wedged)", strings.Join(args, " "), timeout)
	}
	return out, err
}

// snapshotVsockCid reads the vsock cid out of a CH snapshot config, 0 when it
// has none. For a stop-meta written before the meta carried the cid.
func snapshotVsockCid(configPath string) uint32 {
	var cfg struct {
		Vsock *struct {
			Cid uint32 `json:"cid"`
		} `json:"vsock"`
	}
	b, err := os.ReadFile(configPath)
	if err != nil || json.Unmarshal(b, &cfg) != nil || cfg.Vsock == nil {
		return 0
	}
	return cfg.Vsock.Cid
}

// stopDiskOnly is the shared degraded-stop path: flush the guest fs, keep
// the rootfs, take NO memory snapshot, and write a DiskOnly stop-meta so
// /start cold-boots the kept disk. Used by warm-fork clones (always) and
// by the pauseAndSave snapshot-safety gate (ondemand-restored VM whose
// prefault completion can't be confirmed). Caller must hold the sandbox's
// snapUploadLock; we return before any S3 upload so the caller's deferred
// unlock applies.
func stopDiskOnly(sandboxID string, v *vmEntry, reason string, captureToken ...string) error {
	token := ""
	if len(captureToken) > 0 {
		token = captureToken[0]
	}
	_, _ = guestExec(sandboxID, []string{"sh", "-c", "sync"}, 10*time.Second)
	// Volume mounts: the final commit while the guest can still freeze. The
	// next start cold-boots, so it mounts head; no vol-meta.json is kept.
	volFinalCommit(sandboxID, true)
	snapDir := filepath.Join(v.jailDir, "stop-snap")
	// Defensive spec fallback: a vmEntry rebuilt by recovery can carry
	// cpu/ramMb 0 (older entryFromDisk didn't parse them from CH info).
	// Writing zeros here makes the disk-only resume cold-boot a 0-vCPU VM
	// → failed-start. Prefer the live entry, fall back to the PRIOR
	// stop-meta (read before we wipe the dir).
	cpu, ramMb := v.cpu, v.ramMb
	if cpu == 0 || ramMb == 0 {
		var prev stopSnapMeta
		if pb, perr := os.ReadFile(filepath.Join(snapDir, "stop-meta.json")); perr == nil && json.Unmarshal(pb, &prev) == nil {
			if cpu == 0 {
				cpu = prev.Cpu
			}
			if ramMb == 0 {
				ramMb = prev.RamMb
			}
		}
	}
	if err := writeDiskOnlyStopMeta(sandboxID, v, snapDir, cpu, ramMb, token); err != nil {
		return err
	}
	if err := stopVMKeepDisk(sandboxID); err != nil {
		return err // it may still write: not stopped, and its volumes stay open
	}
	volCloseAll(sandboxID, false)
	_ = os.Remove(ondemandMarkerPath(v.jailDir)) // VM is down; provenance resets
	// A PRIOR full stop may have uploaded snap refs to S3 and persisted the
	// pointers in the CP DB. This stop produced NO memory image, so those
	// pointers now reference STALE RAM — a cross-host /resume that trusted
	// them would restore pre-stop memory (the same corruption class this
	// gate exists to prevent). Tell the CP to null the POINTERS. This is a
	// DB-column clear ONLY: the S3 objects (manifests, CAS chunks) are never
	// deleted — chunks are content-addressed and shared across sandboxes/
	// templates/orgs, so deleting any is never safe from a per-sandbox path.
	// Best-effort: migration.ts also distrusts refs older than stopped_at
	// (defense in depth for the case this POST never lands).
	// This executes before sandbox.stop completion registers its capture token.
	// Host ownership plus the live-VM teardown above is the fence for this
	// synchronous invalidation; the token fence is for later async publishers.
	if err := postSnapRefsCleared(sandboxID); err != nil {
		log.Printf("[host-agent] sandbox %s: snap-refs clear POST failed (CP freshness guard still protects cross-host resume): %v", sandboxID, err)
	}
	log.Printf("[host-agent] sandbox %s stopped DISK-ONLY (%s)", sandboxID, reason)
	return nil
}

// writeDiskOnlyStopMeta replaces snapDir with a disk-only stop-meta.json: no
// memory image, so the next start cold-boots the kept rootfs.
func writeDiskOnlyStopMeta(sandboxID string, v *vmEntry, snapDir string, cpu, ramMb int, token string) error {
	if err := trashStopSnapDir(sandboxID, snapDir); err != nil {
		return err
	}
	if err := os.MkdirAll(snapDir, 0755); err != nil {
		return err
	}
	meta := stopSnapMeta{IP: v.ip, Mac: v.mac, Tap: v.tapName, Rootfs: filepath.Join(v.jailDir, "rootfs.ext4"), Cpu: cpu, RamMb: ramMb, CpuMax: stopMetaCPUMax(sandboxID, cpu), Gpus: v.gpus, Cid: v.vsockCid, DiskOnly: true}
	mb, _ := json.Marshal(meta)
	if err := os.WriteFile(filepath.Join(snapDir, "stop-meta.json"), mb, 0644); err != nil {
		return err
	}
	if err := writeLocalStopCapture(snapDir, token); err != nil {
		// Disk-only has no remote RAM generation to confuse this with, and the
		// caller clears any prior refs. Keep completing the coherent cold-stop
		// instead of returning with a still-running guest and a replaced snap dir.
		log.Printf("[host-agent] sandbox %s: disk-only stop capture marker unavailable (continuing safe local stop): %v", sandboxID, err)
	}
	return nil
}

// rollBackStop abandons a stop whose VM is paused: resume it and fail with
// cause, or, when the VM will not resume, tearDown and report the stop done.
// A failed stop is reported as state "running"; a paused VM is not, unless it
// outlives its teardown too.
func rollBackStop(sandboxID string, cause error, resume, tearDown func() error) error {
	rerr := resume()
	if rerr == nil {
		return cause
	}
	log.Printf("[host-agent] sandbox %s: stop abandoned (%v) AND resume failed (%v); force-tearing down (disk kept)", sandboxID, cause, rerr)
	return tearDown()
}

// stopWedgedDiskOnly force-tears-down a VM whose VMM stopped answering mid-stop
// and leaves it resumable as a disk-only stop.
//
// The guest's RAM is lost, but the rootfs is kept and is exactly as current as
// the moment CH died: a cold boot of it is the same outcome as any other
// disk-only stop. Leaving NO stop-meta instead (prod 2026-09-23, node-4) made
// every later start fail on "read stop-meta: no such file or directory", and
// the only way back was a backup restore that discards everything since.
//
// The meta is written BEFORE the teardown so settleStoppedIP holds the guest
// IP exactly as it does for stopDiskOnly. A wedged CH may still be writing its
// snapshot into the fresh dir until it is killed, so anything it left there is
// swept afterwards.
func stopWedgedDiskOnly(sandboxID string, v *vmEntry, reason, token string) error {
	noteStopOutcomeIfUnset(sandboxID, stopPathWedgedVMM)
	return stopKilledDiskOnly(sandboxID, v, reason, token, currentHungStop().killKeepDisk, func() {
		// The VMM is gone: a crash-consistent final commit (no guest freeze; the
		// journal is replayed in userspace), then the devices close.
		volFinalCommitAndClose(sandboxID, false, false)
	})
}

// stopHungDiskOnly is the stop of a guest that does not answer
// (guest_liveness.go): what stopWedgedDiskOnly does, entered before any guest
// call instead of after a failed pause, and inside hungStopBudget. No freeze
// and no memory image are tried: a memory image of a guest whose volumes cannot
// freeze is not resumable anyway (51.158.248.126, 2026-10-30: 30 s of quiesce
// and 60 s of volume_finish, then "its memory image will not be resumed").
func stopHungDiskOnly(sandboxID string, v *vmEntry, why, token string) error {
	t0 := time.Now()
	h := currentHungStop() // read once here: the close may outlive this call
	deadline := t0.Add(h.budget)
	noteStopOutcome(sandboxID, stopPathHung)
	err := stopKilledDiskOnly(sandboxID, v, "the guest is not answering ("+why+"); stopped disk-only without a freeze or a memory image", token, h.killKeepDisk, func() {
		h.commitAndClose(sandboxID, deadline)
	})
	log.Printf("[perf] %s stop path=hung disk_only total=%dms", sandboxID, time.Since(t0).Milliseconds())
	return err
}

// stopKilledDiskOnly kills the VM (disk kept), runs commitClose for its
// volumes, and leaves the jail as a disk-only stop. A VM that outlives the kill
// is not stopped: its volumes stay open, and the stop-meta stays for the start
// after the host has ended it (endLater).
func stopKilledDiskOnly(sandboxID string, v *vmEntry, reason, token string, kill func(string) error, commitClose func()) error {
	snapDir := filepath.Join(v.jailDir, "stop-snap")
	metaErr := errors.New("vm entry has no cpu/ram to cold-boot with")
	if v.cpu > 0 && v.ramMb > 0 {
		metaErr = writeDiskOnlyStopMeta(sandboxID, v, snapDir, v.cpu, v.ramMb, token)
	}
	if err := kill(sandboxID); err != nil {
		return err
	}
	commitClose()
	if metaErr != nil {
		_ = os.RemoveAll(snapDir)
		log.Printf("[host-agent] sandbox %s: %s; torn down with NO stop snapshot (disk-only meta: %v)", sandboxID, reason, metaErr)
		if perr := postStoppedWithoutSnapshot(sandboxID, reason+", so it was torn down without a snapshot"); perr != nil {
			log.Printf("[host-agent] sandbox %s: could not report the missing stop-snapshot: %v", sandboxID, perr)
		}
		return nil
	}
	keep := map[string]bool{"stop-meta.json": true, filepath.Base(snapshotIncarnationPath(snapDir)): true}
	if ents, err := os.ReadDir(snapDir); err == nil {
		for _, e := range ents {
			if !keep[e.Name()] {
				_ = os.RemoveAll(filepath.Join(snapDir, e.Name()))
			}
		}
	}
	_ = os.Remove(ondemandMarkerPath(v.jailDir))
	// Same as stopDiskOnly: refs from an earlier stop now name stale RAM.
	if err := postSnapRefsCleared(sandboxID); err != nil {
		log.Printf("[host-agent] sandbox %s: snap-refs clear POST failed (CP freshness guard still protects cross-host resume): %v", sandboxID, err)
	}
	if err := postGuestStateEvent(sandboxID, "vmm-wedged-on-stop", reason); err != nil {
		log.Printf("[host-agent] sandbox %s: could not report the discarded memory image: %v", sandboxID, err)
	}
	log.Printf("[host-agent] sandbox %s stopped DISK-ONLY (%s; force-torn down, disk kept)", sandboxID, reason)
	return nil
}

// recoverMissingStopMeta turns a jail that holds a kept rootfs but no
// stop-meta.json into a disk-only stop, so the start that found it cold-boots
// the disk instead of failing on "read stop-meta: no such file or directory".
//
// That jail is what a wedged-VMM stop left before stopWedgedDiskOnly existed:
// the VM force-torn down, the disk kept, no meta. The disk is as current as the
// moment CH died, so a cold boot of it is the same outcome that path now
// produces at stop time. Without this, every sandbox stopped that way by an
// older agent stays unstartable after the fix ships, and its only way back is
// a backup restore that discards everything since.
//
// cpu, ramMb and gpus come from the control plane's start payload; the VM entry that
// held them is gone. Returns false, touching nothing, when the meta exists,
// when there is no disk to boot, or when the shape is unknown (an older CP):
// the caller then fails exactly as before. Requires the snapshot lifecycle lock.
func recoverMissingStopMeta(sandboxID, jailDir string, cpu, ramMb, gpus int, cid uint32) (bool, error) {
	snapDir := filepath.Join(jailDir, "stop-snap")
	if _, err := os.Stat(filepath.Join(snapDir, "stop-meta.json")); !os.IsNotExist(err) {
		return false, nil
	}
	if cpu <= 0 || ramMb <= 0 {
		return false, nil
	}
	rootfs := filepath.Join(jailDir, "rootfs.ext4")
	if _, err := os.Stat(rootfs); err != nil {
		if _, serr := os.Stat(filepath.Join(jailDir, "rootfs-resume-src.ext4")); serr != nil {
			return false, nil
		}
	}
	// Anything else in stop-snap/ is a memory snapshot the wedged CH was still
	// writing when it was killed: stale RAM that must never be restored.
	if err := os.RemoveAll(snapDir); err != nil {
		return false, err
	}
	if err := os.MkdirAll(snapDir, 0755); err != nil {
		return false, err
	}
	meta := stopSnapMeta{Rootfs: rootfs, Cpu: cpu, RamMb: ramMb, Gpus: gpus, Cid: cid, DiskOnly: true}
	mb, _ := json.Marshal(meta)
	if err := os.WriteFile(filepath.Join(snapDir, "stop-meta.json"), mb, 0644); err != nil {
		return false, err
	}
	_ = os.Remove(ondemandMarkerPath(jailDir))
	log.Printf("[host-agent] sandbox %s: no stop-meta but the rootfs was kept; recovered as a disk-only stop (cold boot, cpu=%d ram=%dMB)", sandboxID, cpu, ramMb)
	return true, nil
}

// reconcileStopMetaGPUs settles how many GPUs the start claims, between the
// stop's record and the count the control plane asks for (0: it named none).
// Only the record's silence is filled in: a stop by an agent from before the
// field, or a VM that died with no stop of its own. Any other difference fails
// the start: a sandbox must not come back with devices missing and no word of it.
// Requires the snapshot lifecycle lock.
func reconcileStopMetaGPUs(sandboxID, jailDir string, gpus int) error {
	if gpus <= 0 {
		return nil
	}
	path := filepath.Join(jailDir, "stop-snap", "stop-meta.json")
	b, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("read stop-meta: %w", err)
	}
	var meta stopSnapMeta
	if err := json.Unmarshal(b, &meta); err != nil {
		return fmt.Errorf("stop-meta: %w", err)
	}
	if meta.Gpus == gpus && meta.DiskOnly {
		return nil
	}
	if !meta.DiskOnly {
		return fmt.Errorf("gpu_mismatch: the start asks for %d GPU(s) and the stop saved a memory image, which cannot have any", gpus)
	}
	if meta.Gpus != 0 {
		return fmt.Errorf("gpu_mismatch: the start asks for %d GPU(s) and the sandbox stopped with %d", gpus, meta.Gpus)
	}
	meta.Gpus = gpus
	mb, _ := json.Marshal(meta)
	if err := os.WriteFile(path+".tmp", mb, 0644); err != nil {
		return err
	}
	if err := os.Rename(path+".tmp", path); err != nil {
		return err
	}
	log.Printf("[host-agent] sandbox %s: its stop-meta names no GPU; starting with the %d the control plane asks for", sandboxID, gpus)
	return nil
}

// guestWedged reports whether a guest is too wedged to memory-snapshot safely:
// snapshotting it captures a process pileup that the next resume RESTORES (a
// "poisoned" snapshot — the box comes back wedged/FD-exhausted and 502s). Three
// signatures, any of which trips a disk-only stop (→ clean cold-boot on resume):
//  1. STUCK `mountpoint` procs — the incident's EXACT signature. A clean guest
//     has ZERO (the host no longer runs `mountpoint -q`), so even a few is poison;
//     this catches mild cases (e.g. 25) that a raw total-D threshold would miss.
//  2. a large generic uninterruptible-sleep (D) pileup — backstop for any other
//     stuck-IO wedge.
//  3. the guest so FD/PID-exhausted it can't even FORK the probe ("too many open
//     files" / "pipe alloc" / "cannot allocate") — the suffocated end-state,
//     whose empty stdout would otherwise read as healthy.
//
// Bounded: the guest's own `ps`, 6s host ceiling. Fail-OPEN on a vsock TRANSPORT
// error (a transient dial/timeout must never needlessly cold-boot a healthy box) —
// only a guest that actually ANSWERS wedged degrades to a disk-only stop.
func guestWedged(sandboxID string) (bool, error) {
	out, err := guestExec(sandboxID, []string{"sh", "-c",
		`o=$(ps -eo stat,comm 2>/dev/null); m=$(printf '%s\n' "$o"|grep '^D'|grep -c mountpoint); d=$(printf '%s\n' "$o"|grep -c '^D'); echo "$m $d"`}, 6*time.Second)
	if err != nil {
		return false, err
	}
	r, ok := out.(map[string]any)
	if !ok {
		return false, nil
	}
	if ec, _ := r["exit_code"].(int); ec != 0 { // couldn't even run the probe
		blob, _ := r["error"].(string)
		if se, ok := r["stderr"].(string); ok {
			blob += " " + se
		}
		if strings.Contains(blob, "too many open files") ||
			strings.Contains(blob, "pipe alloc") ||
			strings.Contains(blob, "annot allocate") { // (c/C)annot allocate
			return true, nil // suffocated
		}
	}
	if s, ok := r["stdout"].(string); ok {
		if f := strings.Fields(s); len(f) == 2 {
			mp, _ := strconv.Atoi(f[0]) // stuck `mountpoint` procs (precise poison signal)
			dt, _ := strconv.Atoi(f[1]) // total D-state procs (generic backstop)
			if mp >= 3 || dt >= 50 {
				return true, nil
			}
		}
	}
	return false, nil
}

func pauseAndSave(sandboxID string, captureToken ...string) (retErr error) {
	// Where a stop's time goes, one event per stop (resume_timing.go).
	timing := newStopPhaseRecorder(sandboxID, "upload_lock")
	defer func() { timing.emit(retErr) }()
	token := ""
	if len(captureToken) > 0 {
		token = captureToken[0]
	}
	vmsMu.Lock()
	v, ok := vms[sandboxID]
	vmsMu.Unlock()
	// A VM the recovery path is deliberately HOLDING (live CH found, probe not
	// yet answering) must not be judged by the short 3-attempt loop below. The
	// pending registry exists precisely because a transient probe failure is
	// not proof of death. Force-killing here on ~2s of failures would undo
	// that, and the loss is worse than memory state: with no stop-meta written,
	// the next sandbox.start hard-fails on "read stop-meta".
	//
	// But refusing outright failed the stop (sandbox.stop runs once), so give
	// the VMM one probe with a generous budget and adopt it inline. Only a VMM
	// that still does not answer gets the refusal.
	//
	// Not for one that a kill has already failed on: that one is killed again.
	if !ok && isAdoptable(sandboxID) {
		ghost, aerr := adoptHeldNow(sandboxID, "stop")
		if ghost != nil {
			if _, kerr := killIfGhost(sandboxID, ghost); kerr != nil {
				return kerr
			}
			if err := closeVolumesOfKilledVM(sandboxID); err != nil {
				return err
			}
			return fmt.Errorf("%w: %s: the held hypervisor was the leftover of an earlier stop", errAlreadyStopped, sandboxID)
		}
		if aerr != nil {
			log.Printf("[host-agent] sandbox %s: stop arrived while recovery is still holding it and the VMM did not answer (%v); "+
				"refusing the wedged verdict and letting adoption finish", sandboxID, aerr)
			return fmt.Errorf("sandbox %s is pending recovery adoption; retry the stop shortly", sandboxID)
		}
		// Adopted here or, concurrently, by the retry loop.
		vmsMu.Lock()
		v, ok = vms[sandboxID]
		vmsMu.Unlock()
		if !ok {
			return fmt.Errorf("sandbox %s is pending recovery adoption; retry the stop shortly", sandboxID)
		}
	}
	if !ok {
		// vms map lost the entry across a host-agent restart and recoverRunningVMs
		// missed it. Try to recover-on-demand from disk: if the sandbox dir + a live
		// api.sock are present, reconstruct the vmEntry from CH info and proceed.
		//
		// recoverOneFromDisk → entryFromDisk runs a SINGLE `ch-remote info`. Under
		// heavy host load that call can return exit 1 TRANSIENTLY on a perfectly
		// healthy VM (observed prod 2026-07-22, sbx_01KX3PPS: info failed mid-stop
		// under load, the handler declared "recovery failed" and errored, but the
		// VM was fine 8 min later — Running, ch-remote working). A one-shot probe is
		// too brittle to base an unstoppable-box decision on. Retry a few times with
		// short backoff first — this alone fixes the transient-under-load case.
		jailDir := jailDirFor(sandboxID)
		var recovered *vmEntry
		err := errors.New("an earlier kill has not ended it yet")
		for attempt := 1; attempt <= 3 && !isPendingRecovery(sandboxID); attempt++ {
			recovered, err = recoverOneFromDisk(sandboxID)
			if err == nil {
				break
			}
			// No hypervisor, or no api.sock to ask it by: retrying can't help.
			if _, statErr := os.Stat(filepath.Join(jailDir, "api.sock")); os.IsNotExist(statErr) || !jailMayHaveCH(jailDir) {
				break
			}
			if attempt < 3 {
				log.Printf("[host-agent] sandbox %s: recover-for-stop attempt %d/3 failed (%v); retrying", sandboxID, attempt, err)
				time.Sleep(750 * time.Millisecond)
			}
		}
		if err != nil {
			// Distinguish "genuinely stopped" from "genuinely wedged CH". Both make
			// recoverOneFromDisk fail, and only the process itself tells them apart:
			// it goes on when its socket's name is gone, and the socket's file stays
			// when the hypervisor was killed. One that is held was not stopped yet.
			//
			// A VM that ended by itself after the last stop (its socket is the newer
			// file) goes on below as well: nothing is left to kill, but a memory image
			// from before it ran must not be resumed over its disk.
			byItself := mtimeOf(filepath.Join(jailDir, "api.sock")).After(mtimeOf(filepath.Join(jailDir, "stop-snap", "stop-meta.json")))
			if !isPendingRecovery(sandboxID) && !jailMayHaveCH(jailDir) && !byItself {
				// VM truly gone → idempotent no-op. The stop handler unwraps
				// this to state='stopped' without emitting cmd_failed.
				return fmt.Errorf("%w: %s: %v", errAlreadyStopped, sandboxID, err)
			}
			// It is there but ch-remote STILL fails after retries → the VMM is
			// genuinely wedged (kernel-paniced guest, blocked kthread, hung VMM). A
			// dead VMM cannot be snapshotted (no clean memory dump), so we can't
			// produce a resumable stop-snap — but we MUST NOT leave the box stuck-
			// unstoppable leaking a tap/ip/CH. Force it down: SIGKILL the CH for this
			// jail, tear down its TAP, release its IP. Then report 'stopped' (the box
			// IS down; disk is preserved). No stop-snap means a later /start fails
			// cleanly rather than the VM leaking capacity forever. This is the honest
			// outcome the CP handles cleanly (releases capacity, converges the row),
			// versus a hard error that strands the row 'stopping'/'running'.
			//
			// That reasoning holds ONLY when the force-kill actually killed it.
			// If the hypervisor outlived SIGKILL the box is NOT down, and
			// returning nil here is what tells the control plane to converge the
			// row to 'stopped' and free capacity for a VM that is still running.
			// Report the failure instead and let the CP's stop retry escalate.
			log.Printf("[host-agent] sandbox %s: CH wedged (ch-remote failing after retries: %v); force-terminating (disk kept, no resumable snapshot)", sandboxID, err)
			held := pendingCopy(sandboxID)
			if killErr := forceKillWedgedCHFromDisk(sandboxID); killErr != nil {
				return killErr
			}
			stamp := func() error { return stampForceTerminatedStop(jailDir, token) }
			if held != nil && held.saved {
				// The stop before this one gave up on the kill with its whole
				// memory image there: this one completes it.
				stamp = func() error { return writeLocalStopCapture(filepath.Join(jailDir, "stop-snap"), token) }
			}
			if stampErr := stamp(); stampErr != nil {
				log.Printf("[host-agent] sandbox %s: force-terminated stop could not restamp its local capture: %v", sandboxID, stampErr)
			}
			return closeVolumesOfKilledVM(sandboxID)
		}
		v = recovered
	}

	// Serialize with any in-flight S3 upload for this sandbox before we
	// touch the snap dir. Without this, rapid /stop+/resume cycles race:
	// the previous pause's async uploader is still reading
	// stop-snap/memory-ranges when this pause's os.RemoveAll wipes it.
	// Release happens in the upload goroutine's defer below (or in the
	// !s3-configured branch at end of pauseAndSave).
	mu := getSnapUploadLock(sandboxID)
	if err := acquireSnapUploadLockForStop(sandboxID, mu); err != nil {
		return err
	}
	holdsMu := true
	defer func() {
		if holdsMu {
			mu.Unlock()
		}
	}()
	lifecycleFence := getSnapStagingLock(sandboxID)
	lifecycleFence.Lock()
	holdsLifecycleFence := true
	defer func() {
		if holdsLifecycleFence {
			lifecycleFence.Unlock()
		}
	}()

	// `v` was captured before the upload mutex.  A duplicate stop can wait here
	// for the first stop's asynchronous S3 upload (69 s in the production
	// incident); by the time it enters, that first stop has removed vms[id].
	// Continuing with the stale apiSock is unsafe, and reporting a hard failure
	// lets a late completion change an already-stopped row back to running.
	// Revalidate immediately after the wait, before any guest or snapshot I/O.
	timing.begin("checks")
	if err := validateStopOwnershipAfterWait(sandboxID, v); err != nil {
		return err
	}

	// HUNG-GUEST GATE (guest_liveness.go), before every gate below that syncs
	// or freezes the guest: a guest that does not answer can do neither, and
	// waiting each one out cost a minute and more per stop (main2 2026-11-04,
	// 51.158.248.126 2026-10-30). Kill first, commit crash-consistently, stop
	// disk-only, inside hungStopBudget.
	if hung, why := stopTakesHungPath(sandboxID, true); hung {
		stopDiscardsMemory(sandboxID) // the hung path is disk-only already
		timing.mode = "hung_disk_only"
		return stopHungDiskOnly(sandboxID, v, why, token)
	}

	// CALLER'S WORD (stop_discard_memory.go): POST /stop {"memory":"discard"}.
	// Disk-only, so the next start cold-boots the kept disk instead of resuming
	// the memory that was the problem.
	if stopDiscardsMemory(sandboxID) {
		timing.mode = "disk_only"
		return stopDiskOnly(sandboxID, v, "the caller asked for a stop without memory; the next start cold-boots the kept disk", token)
	}

	// A passed-through GPU's state is in the device, which no memory image can
	// hold: the next start cold-boots the kept disk and claims a GPU again.
	if v.gpus > 0 {
		timing.mode = "disk_only"
		return stopDiskOnly(sandboxID, v, "the sandbox has a GPU; the next start cold-boots the kept disk", token)
	}

	// A rootfs the backup integrity gate called DAMAGED (rootfs_repair.go):
	// a memory image would only carry the damaged disk to the next resume.
	// Stop disk-only so the next start can e2fsck it with the VM down.
	if findings, pending := rootfsRepairPending(v.jailDir); pending {
		return stopDiskOnly(sandboxID, v, "rootfs integrity gate found structural damage on a frozen capture ("+findings+"); memory snap skipped so the next start repairs the disk offline", token)
	}

	// Warm forks (restore_clone-origin, detectable by the clone's snap/ dir)
	// get DISK-ONLY stop semantics: CH v52 couldn't reliably re-snapshot a
	// UFFD-ondemand-restored VM (see stopSnapMeta.DiskOnly). Flush the guest
	// fs, keep the rootfs, skip the memory snapshot entirely; /start cold-
	// boots the kept disk. Unless the control plane asked to keep it
	// (keepForkMemory) and the snapshot-safety gate below will vouch for the
	// image: forkStopDecision (stop_discard_memory.go) lets a fork through
	// only when that gate's own test holds for this session.
	if d, why := forkStopDecision(v.jailDir, stopKeepsForkMemory(sandboxID), v.resumedOndemand); d == forkStopDiskOnly {
		return stopDiskOnly(sandboxID, v, why, token)
	}

	// CELLS GET DISK-ONLY STOPS TOO, for the opposite reason: nothing in their
	// memory is worth keeping. A cell's state replicates to the bucket (KV,
	// queues, caches — all Durable Objects with LTX to S3); celld reads the
	// active Worker version from deploy/current.json when it STARTS. A memory
	// image resumed the old process, so three activations and three "restarts"
	// on dev left a cell serving the first version it ever loaded (measured
	// 2026-09-05). Cold-booting the kept rootfs is the restart the activate
	// contract promises, and it is what scale-to-zero means for a cell.
	if stopsDiskOnly(sandboxID) {
		stopCellGracefully(sandboxID)
		return stopDiskOnly(sandboxID, v, "cell: state is in the bucket and the Worker version is read at boot; memory snap skipped, resume = cold boot", token)
	}

	// SNAPSHOT-SAFETY GATE for stop-snap resumes. A VM that was itself
	// restored with memory_restore_mode=ondemand has lazily-faulted RAM:
	// snapshotting it before the UFFD background prefault has finished
	// captures only the RESIDENT pages (measured: 773 ms first save vs
	// 79 ms re-save — the re-save was photographing mostly-empty memory),
	// and resuming THAT produces a braindead guest (vsock binds, agent
	// never answers — or worse, answers one lucky readiness ping, gets
	// reported running, then wedges; observed both, 2026-06-10/13).
	//
	// Predecessor code called waitForUFFDPrefault unconditionally and
	// FAILED OPEN — on timeout or on an unpatched CH it proceeded to
	// take the broken snapshot anyway. Now: if this session is ondemand-
	// restored (in-memory flag OR the on-disk marker, so it survives
	// agent restarts) and prefault completion cannot be CONFIRMED, we
	// degrade to the same disk-only stop the warm forks use. Worst case
	// becomes a cold boot with data intact — never a braindead guest.
	//
	// How long to wait is a function of how much RAM there is to drain, not a
	// constant — see prefaultWaitBudget for the rates and for why the ceiling is
	// a knob. Degrading is still the fail-safe direction: a cold boot with the
	// disk intact beats a memory image that restores a braindead guest. What is
	// NOT acceptable is doing it quietly, so both unconfirmed outcomes now name
	// the loss and report it off-host.
	//
	// The two outcomes are separated because an operator has to act differently
	// on them. A timeout is a load/size problem on one sandbox. An unpatched CH
	// is a host configuration problem that discards RAM on EVERY stop of EVERY
	// resumed box, forever, and the old shared reason string made the two
	// indistinguishable in the journal.
	// Either marker: loadAndResume's (a stop-snap resume) or restoreClone's uffd-session (a warm
	// fork that is keeping its memory). Both are cleared when the session ends and at every cold
	// boot, so a fork that cold-booted once snapshots as an ordinary VM.
	if v.resumedOndemand || hasUFFDRestoreMarker(v.jailDir) {
		ramMb := v.ramMb
		if ramMb <= 0 {
			ramMb = ramMbFromStopMeta(v.jailDir)
		}
		timing.begin("prefault_gate")
		budget := prefaultWaitBudget(ramMb)
		capable := chHasPrefaultLog()
		confirmed := false
		var waited time.Duration
		if capable {
			t0 := time.Now()
			confirmed = waitForUFFDPrefault(v.jailDir, budget)
			waited = time.Since(t0)
		}
		if !confirmed {
			if capable {
				notePrefaultWaitSpent(v.jailDir) // the kill below must not wait it out again
			}
			reportPrefaultRAMLoss(sandboxID, ramMb, budget, waited, capable)
			if !capable {
				return stopDiskOnly(sandboxID, v, fmt.Sprintf(
					"ondemand restore but %s has no background-prefault marker; completion is unconfirmable — GUEST RAM DISCARDED, next start cold-boots", chBinary), token)
			}
			return stopDiskOnly(sandboxID, v, fmt.Sprintf(
				"ondemand restore, prefault unconfirmed after %s of a %s budget (ram=%d MB); memory snap would be incomplete — GUEST RAM DISCARDED, next start cold-boots",
				waited.Round(time.Second), budget, ramMb), token)
		}
	}

	// WEDGE GATE (2026-07-13 mountpoint-pileup incident). NEVER memory-snapshot a
	// guest drowning in uninterruptible (D-state) processes — the stuck-IO/FUSE
	// pileup signature. The snapshot would capture those immortal procs; resuming
	// that image RESTORES the wedge — a "poisoned" snapshot that comes back
	// FD-exhausted and 502s, and re-poisons itself on every subsequent stop. Do a
	// disk-only stop instead, so the next /start cold-boots CLEAN from the intact
	// overlay. This makes any wedged box self-heal on its next stop→resume cycle.
	// Cheap guest probe, fail-OPEN (only a CONFIRMED pileup degrades to disk-only,
	// so a transient probe hiccup never needlessly cold-boots a healthy box — a
	// clean guest is D≈0, far below the threshold).
	if wedged, derr := guestWedged(sandboxID); derr == nil && wedged {
		return stopDiskOnly(sandboxID, v, "wedged guest (mountpoint/D-state pileup or FD exhaustion); memory snap would poison the resume — cold-boot on next start", token)
	}

	// RESERVE GATE. A memory image is written in full to the data disk. Writing
	// it into the reserve takes the space running guests need for their own
	// writes, so a stop that would do that stops disk-only instead.
	timing.begin("prepare")
	ramForSnap := v.ramMb
	if ramForSnap <= 0 {
		ramForSnap = ramMbFromStopMeta(v.jailDir)
	}
	if reason := stopSnapshotReserveRefusal(ramForSnap); reason != "" {
		log.Printf("[host-agent] sandbox %s: %s", sandboxID, reason)
		return stopDiskOnly(sandboxID, v, reason, token)
	}

	snapDir := filepath.Join(v.jailDir, "stop-snap")
	if err := trashStopSnapDir(sandboxID, snapDir); err != nil {
		return err
	}
	if err := os.MkdirAll(snapDir, 0755); err != nil {
		return err
	}
	// The running CH WRITES the memory image into this dir, so it must own it
	// (the jail chown at launch predates this dir). Owned by the uid that CH
	// actually runs as, not the PT_CH_UID configured now: a CH launched before
	// PT_CH_UID was added is uid 0 with no capabilities and owns only root's
	// dirs. See chOwnerForRunningCH.
	chownForRunningCH(v.apiSock, snapDir)

	t := time.Now()
	// ch-remote talks to CH over its API socket; CombinedOutput() blocks until
	// the process exits, so a wedged guest/VMM (e.g. the UFFD resume-freeze —
	// CH alive but unresponsive) makes pause/snapshot hang FOREVER. That hangs
	// this command handler: it never sends a stateUpdate, the row strands
	// 'stopping' indefinitely while the stuck-cmd reaper marks the command
	// failed, and the VM leaks capacity (observed: a wedged guest stuck
	// 'stopping' ~11h, holding cpu/ram). Bound every ch-remote call so the
	// handler always returns within a known ceiling.
	chRemote := func(timeout time.Duration, args ...string) ([]byte, error) {
		ctx, cancel := context.WithTimeout(context.Background(), timeout)
		defer cancel()
		out, err := exec.CommandContext(ctx, "ch-remote",
			append([]string{"--api-socket", v.apiSock}, args...)...).CombinedOutput()
		if ctx.Err() == context.DeadlineExceeded {
			return out, fmt.Errorf("ch-remote %s timed out after %s (VMM wedged)", strings.Join(args, " "), timeout)
		}
		return out, err
	}

	// Volume mounts first: freeze each one's filesystem and switch its epoch,
	// held through the pause and snapshot, so the memory image and the final
	// commit are the same point in time.
	// A big guest takes a stop-snapshot slot first, with its VM still running
	// and untouched (stopsnapslots.go); the slot is given back as soon as CH's
	// snapshot returns.
	timing.begin("snapshot_slot")
	releaseSnapSlot := acquireStopSnapSlot(sandboxID, v.ramMb, stopSnapSlots, stopSnapBigMB, stopSnapSlotWaitMax)
	defer releaseSnapSlot()
	timing.begin("quiesce")
	volPause := volQuiesceForPause(sandboxID)
	defer volPause.release()
	// I/O QUIESCE GATE (2026-09-17, sbx_01M2KN2… on prod ams-3; the full account
	// is in stop_quiesce.go). Freeze the guest's root filesystem so the pause
	// finds its block queue empty: a request in flight at snapshot time is a
	// request the restored guest waits on forever. A guest that cannot freeze
	// is already wedged that way, and gets the disk-only stop that clears it.
	// Last guest-side action before the pause, after every other quiesce, so
	// nothing above has to write into a frozen filesystem.
	quiesce, qerr := freezeGuestForStopSnapshot(sandboxID)
	fsFrozen := quiesce == stopQuiesceFrozen
	switch quiesce {
	case stopQuiesceRefused:
		log.Printf("[host-agent] sandbox %s: guest fs would not freeze for the stop snapshot (%v); a memory image with block I/O in flight restores a wedged guest — stopping disk-only", sandboxID, qerr)
		return stopDiskOnly(sandboxID, v, fmt.Sprintf("guest fs would not freeze (%v); a memory image with block I/O in flight restores a wedged guest — cold-boot on next start", qerr), token)
	case stopQuiesceUnsupported:
		log.Printf("[host-agent] sandbox %s: guest agent has no fs_freeze (%v); synced instead — this memory image is not I/O-quiescent", sandboxID, qerr)
	}
	// Every path below that resumes the VM instead of stopping it must also
	// thaw, or the guest's writes stay blocked until its own watchdog fires.
	resumeVM := func() ([]byte, error) {
		out, err := chRemote(30*time.Second, "resume")
		volPause.thaw()
		if fsFrozen {
			if terr := thawGuestFS(sandboxID); terr != nil {
				log.Printf("[host-agent] sandbox %s: fs_thaw after an abandoned stop snapshot failed (%v); the guest's own %dms watchdog thaws it", sandboxID, terr, stopFreezeHoldMs)
			}
		}
		// The guest's clock stood still for the whole abandoned snapshot.
		if err == nil {
			go guestSyncClock(sandboxID)
		}
		return out, err
	}

	// abandonStop is every failure after the snapshot that gives the stop up:
	// resume and fail with cause, so the CP keeps the box running. A VM that
	// will not resume is wedged paused, not running, so it is torn down
	// disk-only exactly like the snapshot-failure branch below, and the stop
	// succeeds. Returning the error instead had the handler report "running"
	// for a paused (possibly guest-frozen) VM still tracked in vms, which no
	// stale reap ever clears.
	//
	// The image goes first: the guest runs on past it, and a start after a crash
	// would resume it over the disk written since.
	abandonStop := func(cause error, why string) error {
		if terr := trashStopSnapDir(sandboxID, snapDir); terr != nil {
			log.Printf("[host-agent] sandbox %s: clearing the abandoned stop's stop-snap: %v", sandboxID, terr)
		}
		return rollBackStop(sandboxID, cause, func() error {
			_, err := resumeVM()
			return err
		}, func() error {
			timing.mode = "disk_only"
			return stopWedgedDiskOnly(sandboxID, v, why+" and the VM could not be resumed (VMM wedged)", token)
		})
	}

	timing.begin("hypervisor_pause")
	if out, err := chRemote(30*time.Second, "pause"); err != nil {
		// Can't pause → the VMM is wedged; a graceful snapshot is impossible and
		// the VM is unusable. Force it down (bounded SIGTERM→SIGKILL via
		// killCHAndWait) so the host frees the slot and the row converges to
		// 'stopped' instead of stranding 'stopping'. The disk is kept and the
		// stop becomes disk-only, so the next /start cold-boots it.
		log.Printf("[host-agent] sandbox %s: pause failed (%v: %s); force-tearing down wedged VM (disk kept)", sandboxID, err, out)
		return stopWedgedDiskOnly(sandboxID, v, "the VM could not be paused (VMM wedged)", token)
	}
	timing.begin("hypervisor_snapshot")
	timing.mode = "memory_snapshot"
	out, err := chRemote(180*time.Second, "snapshot", "file://"+snapDir)
	releaseSnapSlot()
	if err != nil {
		// Snapshot failed but pause succeeded — try to resume (bounded) so the
		// row returns to 'running' and the user can retry. If resume ALSO fails
		// the VM is wedged in a paused state: force it down rather than strand it.
		if _, rerr := resumeVM(); rerr != nil {
			log.Printf("[host-agent] sandbox %s: snapshot AND resume failed; force-tearing down (disk kept): snap=%v resume=%v", sandboxID, err, rerr)
			// What the stop kept is the disk: the [stop-timing] line says so.
			timing.mode = "disk_only"
			return stopWedgedDiskOnly(sandboxID, v, "the snapshot failed and the VM could not be resumed (VMM wedged)", token)
		}
		return fmt.Errorf("snapshot: %w: %s", err, out)
	}
	// A VM launched by an older agent may still carry a hot-plugged virtio-fs
	// device. Strip it so the published snapshot never depends on a daemon this
	// agent does not run. If the durable rewrite fails, resume the live VM and
	// return an explicit error instead of publishing the snapshot.
	timing.begin("snapshot_finalize")
	if _, err := stripSnapshotFSDevices(filepath.Join(snapDir, "config.json")); err != nil {
		return abandonStop(fmt.Errorf("strip snapshot fs devices: %w", err), "the snapshot config could not be rewritten")
	}
	// A stored snapshot never carries direct I/O on its root disk: the resume
	// decides (root_disk_direct.go). A failure leaves direct=on in it, which
	// every resume by this agent rewrites anyway.
	if err := bufferRootDiskInSnapshot(filepath.Join(snapDir, "config.json")); err != nil {
		log.Printf("[host-agent] sandbox %s: snapshot config root disk mode: %v", sandboxID, err)
	}

	meta := stopSnapMeta{IP: v.ip, Mac: v.mac, Tap: v.tapName, Rootfs: filepath.Join(v.jailDir, "rootfs.ext4"), Cpu: v.cpu, RamMb: v.ramMb, CpuMax: stopMetaCPUMax(sandboxID, v.cpu), Cid: v.vsockCid, FsFrozen: fsFrozen}
	mb, _ := json.Marshal(meta)
	if err := os.WriteFile(filepath.Join(snapDir, "stop-meta.json"), mb, 0644); err != nil {
		// Keep the guest runnable; returning while CH stays paused would strand
		// a frozen guest.
		return abandonStop(err, "the stop metadata write failed")
	}
	if err := writeLocalStopCapture(snapDir, token); err != nil {
		// Same rollback as a stop-meta write failure: CH is paused but still owns
		// the live disk. Resume it before returning so a marker fsync failure can
		// never strand a paused guest or report a half-completed stop.
		return abandonStop(fmt.Errorf("write stop capture identity: %w", err), "the stop capture marker could not be written")
	}

	// Capture jailDir before stopVMKeepDisk clears the vmEntry — we need it
	// for the async S3 upload below.
	jailDirSnap := v.jailDir

	timing.begin("teardown")
	// Tear down the CH process and TAP. The rootfs file stays where it is so
	// loadAndResume can find it. The IP slot is held for that start.
	if err := endSavedVM(sandboxID); err != nil {
		return err
	}
	timing.begin("volume_finish")
	// The final commit of every frozen volume epoch, vol-meta.json for the
	// resume, and the devices closed. Before the stop-snap upload below, which
	// carries vol-meta.json to whichever host resumes it.
	volPause.finish(snapDir)
	volShareSnapshot(sandboxID, snapDir)
	// Full snapshot taken (either a cold-booted VM, or an ondemand restore
	// whose prefault CONFIRMED full residency) — the new stop-snap is
	// complete and canonical, so memory provenance resets here too.
	_ = os.Remove(ondemandMarkerPath(v.jailDir))
	timing.begin("post")
	log.Printf("[host-agent] sandbox %s paused+saved in %dms (snap=%s)", sandboxID, time.Since(t).Milliseconds(), snapDir)

	// Best-effort: ship rootfs + stop-snap to S3 via CAS so any host can
	// cross-host /resume. The UPLOAD is async — the /stop API must not wait on S3
	// (multi-second for 8 GiB at the host's S3 link speed; user expects
	// /stop ≈ 1 s) — and SO IS THE CLONE IT UPLOADS FROM.
	//
	// THE CLONE USED TO BE SYNCHRONOUS AND IT COST THE WHOLE STOP. Prod, split at
	// the 2026-08-12 13:20-13:31 roll that shipped it: sandbox.stop p50 1,514 ms →
	// 28,959 ms (max 104,223 ms), the step change reproduced on all three hosts,
	// while sandbox.start was unchanged. No stop FAILED — the per-row deadline had
	// ~5x headroom — it was pure latency handed to whoever called /stop.
	//
	// What the guarantee actually requires is narrower than "before the stop
	// returns": the clone must be taken before the GUEST RUNS AGAIN. #617 shipped
	// exactly that fence (awaitSnapStaging, above) and both doors into the rootfs
	// — loadAndResume and sandbox.resize_boot — already wait on it. So the fence is
	// ACQUIRED HERE, on this goroutine, before the stop returns, and the clone runs
	// behind it. The cost moves off every stop and onto the start that races its
	// own stop's clone; the control plane budgets that start
	// (startVisibilityTimeoutS, apps/api/src/hostCommandPolicy.ts).
	//
	// "RARE" IS THE ONE WORD THIS PARAGRAPH GOT WRONG. Prod over the 72 h to
	// 2026-08-12 22:45: 84 of 364 starts (23.1%), across 20 distinct sandboxes,
	// were picked within 60 s of that same sandbox's own stop finishing — and the
	// clone runs 20-45 s, so most of that window is inside it. It is a 1-in-4 tail,
	// not an anomaly, and the trade is still the right one: it is ONE start waiting
	// instead of EVERY stop waiting (p50 1,514 → 28,959 ms, above). What it is not
	// is rare, and anyone sizing startVisibilityTimeoutS should plan for the tail.
	//
	// If the clone or the upload fails the local stop-snap stays canonical and
	// same-host /resume works, but there is no rsync fallback on this fleet: with
	// no fresh snap_refs the CP REFUSES a cross-host move outright
	// (crossHostTransferRefusal, apps/api/src/migration.ts), so the sandbox cannot
	// be live-migrated off this host until its next stop uploads, and evacuating it
	// degrades to sandbox.archive. Refs only land in the DB on full upload success.
	//
	// Feature-gated. Set PT_STOP_SNAP_S3=0 (or unset and ship no S3 env
	// at all) to opt out per-host while the feature rolls out.
	if startSnapUploadWithLifecycleFence(sandboxID, jailDirSnap, mu, lifecycleFence, token) {
		holdsMu = false // ownership of mu is the upload goroutine's now
		holdsLifecycleFence = false
	}
	return nil
}

// endSavedVM ends a VM whose memory image is complete. Paused as it is, it can
// still have a write of the guest on its way to a disk, and that is what keeps a
// hypervisor alive after a kill. So the stop goes on once it has ended, not
// before, and waits for that while the command has time. Past that the stop
// fails with its image, its address and its volumes kept, and the host goes on
// ending the VM (endLater).
func endSavedVM(sandboxID string) error {
	err := stopVMKeepDisk(sandboxID)
	if err == nil {
		return nil
	}
	noteSaved(sandboxID)
	for wait := time.Now().Add(savedKillWait); jailMayHaveCH(jailDirFor(sandboxID)); time.Sleep(200 * time.Millisecond) {
		by := wait
		if until, ok := firstHoldEnds(sandboxID); ok {
			by = until.Add(-savedKillReserve)
		}
		if !time.Now().Before(by) {
			return err
		}
	}
	return stopVMKeepDisk(sandboxID) // what it ran on goes back
}

// savedKillReserve is what endSavedVM leaves of the command's time for the
// volumes' last commits, and savedKillWait how long it waits when no command is
// running (the end of a hot pause).
var savedKillReserve, savedKillWait = 15 * time.Second, 30 * time.Second

// Test seam; production callers use the *WithLifecycleFence forms (pauseAndSave,
// and startSnapPushForCapture for retries and control-plane re-pushes).
//
// startSnapUploadInBackground takes this sandbox's /start fence, hands the clone
// and the upload to a goroutine, and reports whether it took ownership of the
// caller's snapUploadLock (false = S3 is not configured and the caller keeps it).
//
// A FUNCTION RATHER THAN AN INLINE BLOCK because the ordering it implements is the
// whole correctness of this change and pauseAndSave cannot be driven by a test —
// it needs a live cloud-hypervisor. Here the tests run the REAL sequence: fence
// acquired on the caller, released by the worker, refs cleared on every path that
// publishes nothing.
func startSnapUploadInBackground(sandboxID, jailDirSnap string, mu *sync.Mutex, captureToken ...string) bool {
	fence := getSnapStagingLock(sandboxID)
	fence.Lock()
	if startSnapUploadWithLifecycleFence(sandboxID, jailDirSnap, mu, fence, captureToken...) {
		return true
	}
	fence.Unlock()
	return false
}

// startSnapUploadWithLifecycleFence transfers an already-held lifecycle fence
// to the staging goroutine. pauseAndSave acquires it after snapUploadLock and
// before mutating the live snapshot, preserving the upload -> lifecycle order.
func startSnapUploadWithLifecycleFence(sandboxID, jailDirSnap string, mu, fence *sync.Mutex, captureToken ...string) bool {
	token := ""
	if len(captureToken) > 0 {
		token = captureToken[0]
	}
	if s3Client != nil && os.Getenv("PT_STOP_SNAP_S3") != "0" {
		// TAKE THE FENCE ON THIS GOROUTINE, BEFORE THE STOP RETURNS. Not inside the
		// goroutine below: between this stop returning and that goroutine being
		// scheduled, the CP is free to mark the row 'stopped' and dispatch a /start,
		// and awaitSnapStaging would find the lock FREE. The guest would then run on
		// the live rootfs cp is about to read, and the manifest published from that
		// clone pairs a post-restart disk with pause-time RAM — the exact tear the
		// fence exists to prevent, just reached through a scheduling window instead
		// of through the upload. Acquire on the caller; the worker owns the unlock
		// (stageSnapUnderFence releases it the moment the clone is on disk).
		//
		// The fence is already held (pauseAndSave, or a retry that re-checked its
		// capture under it). A retry still pending for an older capture of this
		// sandbox must not fire into this one.
		snapPushRetrySupersede(sandboxID, token)
		go func() {
			defer mu.Unlock()
			uploadDir, cleanup, cerr := stageSnapUnderFence(sandboxID, jailDirSnap, fence)
			if cerr != nil {
				log.Printf("[host-agent] sandbox %s: snap→S3 skipped, could not stage an immutable clone "+
					"(this sandbox cannot be live-migrated off this host until its next stop uploads; "+
					"evacuation degrades to archive): %v", sandboxID, cerr)
				clearStaleSnapRefs(sandboxID, "the staging clone failed", token)
				scheduleSnapPushRetry(sandboxID, jailDirSnap, token, cerr)
				return
			}
			defer cleanup()
			causeCtx, cancelCause := context.WithCancelCause(context.Background())
			defer cancelCause(nil)
			ctx, cancel := context.WithTimeout(causeCtx, 30*time.Minute)
			defer cancel()
			// Registered for the life of the push, removed before the lock is
			// released (defers run last-registered first; mu.Unlock above runs
			// last of all). A later stop finds it here and cancels us; so does
			// a delete, with a cause.
			snapUploadCancels.Store(sandboxID, cancel)
			defer snapUploadCancels.Delete(sandboxID)
			snapUploadCauses.Store(sandboxID, cancelCause)
			defer snapUploadCauses.Delete(sandboxID)
			release, serr := acquireSnapPushSlot(ctx, sandboxID)
			if serr != nil {
				if snapUploadDeleted(ctx) {
					log.Printf("[host-agent] sandbox %s: snap→S3 abandoned while queued — the sandbox was deleted", sandboxID)
					return
				}
				if errors.Is(ctx.Err(), context.Canceled) {
					log.Printf("[host-agent] sandbox %s: snap→S3 abandoned while queued — superseded by a newer stop", sandboxID)
					clearStaleSnapRefs(sandboxID, "a newer stop superseded the queued upload", token)
					return
				}
				log.Printf("[host-agent] sandbox %s snap→S3 failed before it started (queued past its deadline; no cross-host "+
					"migration for this sandbox until its next stop uploads): %v", sandboxID, serr)
				clearStaleSnapRefs(sandboxID, "the upload never left the push queue", token)
				scheduleSnapPushRetry(sandboxID, jailDirSnap, token, serr)
				return
			}
			defer release()
			refs, err := uploadVMDirToS3(ctx, sandboxID, uploadDir)
			uploaded, _ := takeUploadedChunks(refs.Generation)
			if err != nil {
				if snapUploadDeleted(ctx) {
					// Nothing to publish or clear: the row is tombstoned and the
					// delete has already removed what we were reading.
					log.Printf("[host-agent] sandbox %s: snap→S3 abandoned — the sandbox was deleted", sandboxID)
					return
				}
				if errors.Is(ctx.Err(), context.Canceled) {
					// Not a failure: a newer stop owns this sandbox now and our
					// image is already out of date. Publish nothing, point at
					// nothing, get out of its way.
					log.Printf("[host-agent] sandbox %s: snap→S3 abandoned — superseded by a newer stop", sandboxID)
					clearStaleSnapRefs(sandboxID, "a newer stop superseded the upload", token)
					return
				}
				log.Printf("[host-agent] sandbox %s snap→S3 failed (no cross-host migration for this "+
					"sandbox until its next stop uploads; evacuation degrades to archive): %v", sandboxID, err)
				clearStaleSnapRefs(sandboxID, "the upload failed", token)
				scheduleSnapPushRetry(sandboxID, jailDirSnap, token, err)
				return
			}
			// Only persist refs once BOTH the rootfs + memory manifests
			// landed (HasRootfs && HasMemory). Anything partial would
			// trick the migration path into thinking the sandbox can be
			// fully resumed from S3 when it actually can't.
			if !refs.HasRootfs() || !refs.HasMemory() {
				log.Printf("[host-agent] sandbox %s snap→S3 partial (rootfs=%v mem=%v), not persisting refs",
					sandboxID, refs.HasRootfs(), refs.HasMemory())
				clearStaleSnapRefs(sandboxID, "the upload was partial", token)
				scheduleSnapPushRetry(sandboxID, jailDirSnap, token, fmt.Errorf("partial upload rootfs=%v mem=%v", refs.HasRootfs(), refs.HasMemory()))
				return
			}
			refs.CaptureToken = token
			lifecycleUnlock := lockSnapLifecycle(sandboxID)
			incarnation, incarnationErr := readStopSnapMarker(filepath.Join(jailDirSnap, "stop-snap"))
			if incarnationErr == nil && incarnation.CaptureToken == token {
				if markerErr := writeStopSnapIncarnation(filepath.Join(jailDirSnap, "stop-snap"), refs); markerErr != nil {
					log.Printf("[host-agent] sandbox %s: could not persist local snapshot generation marker: %v", sandboxID, markerErr)
				}
			}
			lifecycleUnlock()
			if perr := postSnapRefs(sandboxID, refs, token); perr != nil {
				log.Printf("[host-agent] sandbox %s snap→S3 uploaded OK but CP POST failed: %v", sandboxID, perr)
				scheduleSnapPushRetry(sandboxID, jailDirSnap, token, fmt.Errorf("snap-refs POST: %w", perr))
				return
			}
			snapPushRetryForget(sandboxID)
			if len(uploaded.memory) > 0 {
				publishColdHints(sandboxID, jailDirSnap, uploaded)
			}
		}()
		return true
	}
	return false
}

// clearStaleSnapRefs nulls the CP's snap-ref pointers for a stop that captured a
// new image and then failed to publish it.
//
// THIS IS THE HALF THAT MOVING THE CLONE OFF THE STOP PATH MAKES MANDATORY.
// While the clone was synchronous, a staging failure was at least knowable inside
// the command that caused it. Now the stop has already returned 'stopped', the CP
// has recorded stopped_at, and every later failure happens where nothing is
// listening. What is left behind is the dangerous part: the snap_refs columns
// still point at the PREVIOUS stop's rootfs+memory pair. Those bytes are
// self-consistent — and they are a whole session out of date. A cross-host resume
// that trusted them would silently hand the user an older machine, which is the
// same corruption class (right bytes, wrong point in time) that postSnapRefsCleared
// was added to stopDiskOnly for.
//
// So every path in the upload goroutine that does NOT publish fresh refs clears
// the old ones instead. Strictly a DB column clear on the CP; no S3 object is ever
// deleted (chunks are content-addressed and shared).
//
// Best-effort, and the fallback is real rather than hopeful: migration.ts only
// trusts refs whose snap_refs_uploaded_at is >= the row's stopped_at, and it calls
// itself "defense in depth behind the host's snap-refs clear" — this is the half
// it is defending. No captureErr: the log line above every call site already names
// the sandbox and the consequence, and the realistic cause (ENOSPC) pages on its
// own.
func clearStaleSnapRefs(sandboxID, why string, captureToken ...string) {
	if err := postSnapRefsCleared(sandboxID, captureToken...); err != nil {
		log.Printf("[host-agent] sandbox %s: snap-refs clear POST failed after %s — the CP may still hold "+
			"the PREVIOUS stop's pointers (its uploaded_at < stopped_at freshness guard is what stops a "+
			"cross-host resume trusting them): %v", sandboxID, why, err)
	}
}

// forceKillWedgedCHFromDisk is the last-resort teardown for a sandbox whose CH
// is GENUINELY wedged — api.sock present on disk but ch-remote unresponsive even
// after pauseAndSave's retries — and which is NOT tracked in the vms map (so the
// normal teardownVM path, which reads tap/ip from the vmEntry, can't run). A
// wedged VMM can't be paused/snapshotted, but it MUST NOT be left stuck-
// unstoppable leaking a tap/ip/CH. This reclaims everything from what's readable
// off disk / /proc:
//   - the CH process's kernel+device args carry the tap name (--net tap=…) and
//     guest IP (pt_ip=… in --cmdline), still readable via /proc/<pid>/cmdline
//     even while the VMM's API socket is dead — that's the reclaim source.
//   - SIGKILL every CH bound to this jailDir, CONFIRM it died, and only then
//     tear down the TAP and release the IP slot.
//
// It returns an error when the hypervisor OUTLIVES the kill. That is not a
// pedantic distinction: freeing the address of a VM that is still running is
// how a duplicate guest IP is minted, and the caller must report a failed stop
// rather than let the row converge to 'stopped'.
//
// keepDisk semantics: the jailDir (rootfs + any stop-snap) is left intact — this
// is a stop, not a delete. No new stop-snap is produced (a dead VMM has no clean
// memory image), so a later /start fails cleanly rather than resuming garbage.
// Idempotent + fail-safe: every step is best-effort; a missing pid / already-dead
// CH / absent tap all no-op.
// stampForceTerminatedStop makes the jail's local stop capture describe the
// stop that just force-terminated a wedged hypervisor. That stop completes as
// 'stopped' with its own command id as the row's capture token, but it wrote
// no snapshot, so the stop-snap left on disk still carries the marker of an
// earlier capture. The next start cold-boots the kept rootfs and would report
// that earlier token as what it resumed.
//
// The old marker goes first, so a failure below leaves no identity claim
// rather than a wrong one. Any memory image is downgraded to disk-only: the
// guest ran past it, so it no longer matches the disk.
func stampForceTerminatedStop(jailDir, captureToken string) error {
	snapDir := filepath.Join(jailDir, "stop-snap")
	if err := os.Remove(snapshotIncarnationPath(snapDir)); err != nil && !os.IsNotExist(err) {
		return err
	}
	if _, err := os.Lstat(filepath.Join(snapDir, "stop-meta.json")); os.IsNotExist(err) {
		return nil
	}
	if _, err := consumeStopSnapMemoryImage(snapDir); err != nil {
		return err
	}
	return writeLocalStopCapture(snapDir, captureToken)
}

func forceKillWedgedCHFromDisk(sandboxID string) error {
	return forceKillUntracked(sandboxID, takePending(sandboxID))
}

// forceKillUntracked is forceKillWedgedCHFromDisk for the held entry (nil: it
// was not held) that the caller took out of pendingVMs. That entry knows the TAP
// and address also of a VM whose files say nothing of them any more, and whoever
// took it is the only one to give them back, once, when the VM is gone.
func forceKillUntracked(sandboxID string, held *pendingVM) error {
	jailDir := jailDirFor(sandboxID)
	gpuClaim := gpuClaimOf(sandboxID) // of the VM killed below, not of a later one
	if held == nil {
		// Read off the wedged CH itself BEFORE we kill it.
		held = unheldVM(sandboxID, findCHPidForSock(filepath.Join(jailDir, "api.sock")))
	}
	vm := *held

	// SIGKILL every CH process bound to this jailDir (there may be a ghost from a
	// prior botched pause holding the rootfs flock too), then CONFIRM they died.
	// This is the same jailDir-scoped killer teardownVM uses; it doesn't need a
	// tracked Cmd handle.
	if survivors, alive := killCHForJailVerified(jailDir); alive != nil {
		// The VM may STILL BE RUNNING. Everything below this point — freeing the
		// address, deleting the TAP — describes a machine that is gone, and
		// doing any of it to a live VM is how a duplicate guest IP is minted
		// and how a running guest loses its NIC.
		//
		// So: hold the address, leave the TAP alone, and report a failure. A
		// stop that says "stopped" here is the lie the whole incident rests on:
		// the control plane converges the row, capacity is released, and the
		// next create is handed an address a live VM is answering ARP for.
		where := "force-kill"
		if vm.ending {
			where = "repeated force-kill" // the first one raised the alert
		}
		holdGuestIPForSurvivingCH(sandboxID, vm.ip, survivors, where)
		endLater(sandboxID, &vm)
		return fmt.Errorf("sandbox %s: %w; guest IP %q and tap %q NOT released", sandboxID, alive, vm.ip, vm.tap)
	}
	releaseGPUs(gpuClaim)
	// Reclaim the network resources the dead CH was holding.
	vm.release()
	// The VMM is down; clear any ondemand provenance so a later /start reasons
	// about a clean slate.
	_ = os.Remove(ondemandMarkerPath(jailDir))
	log.Printf("[host-agent] sandbox %s force-terminated wedged CH (tap=%q ip=%q released, disk kept)", sandboxID, vm.tap, vm.ip)
	return nil
}

// closeVolumesOfKilledVM commits and closes what a VM left open that a stop
// killed unpaused: nobody else would before the agent's next start. Not when a
// start had the sandbox first and its VM runs, or was killed and has not ended:
// the open mounts are that one's, and the error says so.
func closeVolumesOfKilledVM(sandboxID string) error {
	defer lockSnapLifecycle(sandboxID)()
	if err := validateStopOwnershipAfterWait(sandboxID, nil); !errors.Is(err, errAlreadyStopped) {
		return err
	}
	volFinalCommitAndClose(sandboxID, false, false)
	return nil
}

// holdGuestIPForSurvivingCH keeps a guest address reserved when the hypervisor
// holding it outlived SIGKILL.
//
// SIGKILL cannot be caught, so a kill reads as certain — but it does not take
// effect while the task sits in uninterruptible (D) sleep, and this fleet wedges
// there routinely (cp --reflink inside XFS AGF buffer-lock contention, tens of
// minutes at a time). The address must therefore be treated as OCCUPIED, which
// means three things, not one:
//
//   - usedIPs, so allocIP cannot hand it out;
//   - liveHeldIP, so reserveIPsFromStoppedSnaps will not record a stopped owner
//     for an address a live VM is sitting on;
//   - and stoppedIPOwner CLEARED, because an owner entry is an EXEMPTION from
//     the duplicate-IP refusal — reclaimGuestIP's "this is being held FOR me"
//     branch. While a live process is on this address nobody may be exempt, and
//     the sandbox most likely to hold such a claim is this one.
//
// It reports off-host rather than only logging: an unkillable VMM is not
// self-correcting, and the address stays out of the pool until it dies.
func holdGuestIPForSurvivingCH(sandboxID, ip string, survivors []int, where string) {
	noteWedgedVMM(sandboxID, survivors, where) // reported off-host on every heartbeat (wedged_vmm.go)
	var hi, lo int
	if n, _ := fmt.Sscanf(ip, "10.42.%d.%d", &hi, &lo); n == 2 {
		oct := (hi << 8) | lo
		ipMu.Lock()
		usedIPs[oct] = true
		liveHeldIP[oct] = struct{}{}
		delete(stoppedIPOwner, oct)
		ipMu.Unlock()
	}
	what := fmt.Sprintf("cloud-hypervisor pid(s) %v survived SIGKILL", survivors)
	if len(survivors) == 0 {
		what = "nothing proves that its cloud-hypervisor has ended"
	}
	log.Printf("[host-agent] sandbox %s: %s (%s) — guest IP %q stays reserved; the VM may still run",
		sandboxID, what, where, ip)
	if len(survivors) == 0 {
		// One process makes every such look on this host uncertain: one alert
		// about it, not one for each VM that waits for it.
		if pid := chUnreadPid.Load(); chUnreadTold.Swap(pid) != pid {
			captureErr(fmt.Errorf("pid %d cannot be read and may be a cloud-hypervisor: this host cannot tell which VMs have ended, and their deletes and stops wait", pid),
				"ch-unreadable", map[string]string{"host": hostID, "sandbox": sandboxID, "where": where})
		}
		return
	}
	// Teardown and stale reap already register killed PIDs with the diagnostic
	// watchdog. Force-kill uses a separate verifier; retain its direct alert.
	if where == "force-kill" {
		captureErr(fmt.Errorf("%s for sandbox %s; guest IP %q remains held", what, sandboxID, ip),
			"ch-survived-sigkill", map[string]string{"host": hostID, "sandbox": sandboxID, "where": where})
	}
}

// reclaimGuestIP re-reserves the guest address a stopped sandbox is resuming
// onto, and REFUSES it when that slot now belongs to somebody else. Returns the
// pool index to release on a later failure, or -1 when meta.IP is not a pool
// address (pre-IP stop-meta, hand-edited value) — the resume then proceeds with
// nothing to release, exactly as before.
//
// A stop frees the address back into the pool (stopVMKeepDisk → releaseIP), so
// while the box sits stopped allocIP can and does hand 10.42.X.Y to a brand-new
// sandbox. The startup reservation added after the 2026-08-04 node-4 collision
// only covers hypervisors that are LIVE when the agent boots; a resume walking
// back onto a re-issued address is the other half of the same bug, and the
// symptom is identical: the two guests ARP-fight, DNS still answers (a short UDP
// exchange with the gateway) while every TCP connection dies, both rows read
// 'running' and health is green, so it reaches the user as a session that hangs
// forever.
//
// WHY THIS FAILS THE RESUME INSTEAD OF ALLOCATING A DIFFERENT ADDRESS
// A memory restore cannot be re-addressed here. The guest comes back holding
// meta.IP in its restored kernel state; CH rebuilds the net device from the
// snapshot's baked MAC; and that MAC *encodes* the address (allocIP writes
// 02:42:00:00:HI:LO), which is how entryFromDisk recovers a VM's IP after a
// host-agent restart. Moving this guest would take the clone path's whole
// machinery — detached TAP, a patched MAC in the restore config, reconfigure_net
// over vsock, verifyGuestOnIP — and whenever reconfigure_net did not land the
// guest would sit on the OLD address anyway: the collision we are refusing, plus
// a second slot burned. A failed-start naming the conflict is recoverable in one
// /start (the scheduler can place it on another host); an invisible ARP fight
// cost prod hours. A disk-only resume has no such constraint: it cold-boots, so
// on a refusal it takes a fresh address instead of failing.
//
// Re-entrant on purpose: at-least-once command delivery makes a redelivered
// sandbox.start normal, so a box already tracked at this address finds its OWN
// reservation and proceeds rather than reporting a collision with itself.
func reclaimGuestIP(sandboxID, ip string) (int, error) {
	return claimGuestIP(sandboxID, ip, true, false)
}

// precheckResumeIP runs reclaimGuestIP's verdict WITHOUT taking the address.
// The sandbox.start handler calls it before anything slow (the lifecycle lock,
// the S3 snap fetch, volume reopen), so a start that reclaimGuestIP is going to
// refuse is refused in microseconds instead of after the fetch.
func precheckResumeIP(sandboxID, ip string) error {
	_, err := claimGuestIP(sandboxID, ip, false, false)
	return err
}

// precheckArrivingResumeIP is precheckResumeIP for a box whose memory image is
// about to be fetched here from S3. Its image carries ip, so once the fetch
// lands and registers that (reserveStoppedIPFromJail) it is a claimant like
// any sibling, and an address only STOPPED boxes hold is no reason to refuse it.
// Asked with the plain rule instead, it was refused for not yet having a claim
// the fetch it was deciding on would have given it.
//
// PROD 2026-10-15 (24 h, five hosts): 242 starts refused "already reserved on
// this host (live hypervisor or in-flight allocation)", 241 of them Kortix. In
// every one the address was held by a stopped or archived box on that host,
// never a live VM: 195 came after a sandbox.fetch_snap that registered no
// claim, and 39 were this precheck refusing before the fetch. 31 of the boxes
// never started again.
//
// Only the precheck relaxes. The real claim (reclaimGuestIP) still requires the
// registered stop-meta, so a stale hint costs a wasted fetch, never a duplicate
// address; a live occupant (no stopped owner set) is refused as before.
func precheckArrivingResumeIP(sandboxID, ip string) error {
	_, err := claimGuestIP(sandboxID, ip, false, true)
	return err
}

// claimGuestIP is the one decision behind reclaimGuestIP (commit=true: take the
// address) and precheckResumeIP (commit=false: only answer). One function so
// the early refusal and the real one can never disagree. arriving is
// precheckArrivingResumeIP's: answer as if the box already held the claim its
// fetched stop-meta will register. It never takes an address.
func claimGuestIP(sandboxID, ip string, commit, arriving bool) (int, error) {
	// A deleted VM's address whose teardown a burst held back
	// (teardown_yield.go) is released first, by the precheck too: it is free,
	// only late, and a precheck that saw it held would refuse the start. That
	// one teardown (an ip and a few nft processes) is the only work the
	// precheck can do.
	claimDeferredTeardownIP(ip)
	arriving = arriving && !commit
	var hi, lo int
	if n, _ := fmt.Sscanf(ip, "10.42.%d.%d", &hi, &lo); n != 2 {
		return -1, nil
	}
	idx := (hi << 8) | lo
	ipMu.Lock()
	baked := templateIPClaims[idx]
	ipMu.Unlock()
	if baked {
		// Allowed (the box needs this exact address back), but every fork of the
		// template wakes up holding it too (template_ip_claims.go, #4434).
		log.Printf("[host-agent] %s claims %s, a snapshot template's baked address", sandboxID, ip)
	}

	// Who holds it? A tracked VM names the thief in the error, which is what an
	// operator needs to act (stop that box, or resume this one elsewhere).
	vmsMu.Lock()
	holder := ""
	for id, v := range vms {
		if v != nil && v.ip == ip && id != sandboxID {
			holder = id
			break
		}
	}
	self := vms[sandboxID] != nil && vms[sandboxID].ip == ip
	vmsMu.Unlock()

	ipMu.Lock()
	defer ipMu.Unlock()
	// The claim itself is the compare-and-set under ipMu: allocIP holds the same
	// lock, so no concurrent create can slip between the check and the set.
	// An address reserved FOR this sandbox from its own stop-snap is not an
	// occupant to refuse — it is this box's address being held until it comes
	// back. Anything else keeps the existing refusal: a duplicate guest IP is the
	// 2026-08-05 outage, where DNS resolves, TCP dies, and the user reads it as
	// "no internet".
	if owners, ok := stoppedIPOwner[idx]; ok {
		// A SIBLING counts as mine. owners is the set of STOPPED boxes holding the
		// address, and a non-empty set proves no VM is on it (the takeover below
		// wipes it). Every other box whose stop-snap carries the address
		// (stopClaims) may therefore take it from a stopped holder. Refusing it
		// was the prod symptom of 2026-10: after one sibling resumed and stopped,
		// the hold named only that sibling, the rest read "reserved ... no tracked
		// owner" and were re-placed across hosts (S3 fetch_snap, up to ~53 s).
		_, mine := owners[sandboxID]
		_, sibling := stopClaims[idx][sandboxID]
		if mine || sibling || arriving {
			// A RESERVATION IS NOT AN EVICTION ORDER. It means "no new create may
			// take this address"; it never meant "I may take it back from a VM
			// that is running on it right now".
			//
			// This branch returned unconditionally, which put the refusal below —
			// the one that names the live holder — out of reach for exactly the
			// sandbox most likely to collide. 2026-08-11, ams-3: a resume from
			// stop-snap reclaimed 10.42.1.188 while sbx_01KZ3MZ… was live on it.
			// DNS still resolves and TCP dies, so the user reads it as "no
			// internet"; the control plane's detector then healed it by STOPPING
			// a live customer sandbox.
			//
			// reserveIPsFromStoppedSnaps no longer records ownership of a
			// live-held address, so this should now be unreachable. It stays
			// because the two guards fail independently: that one is built from
			// /proc at recovery, which can be incomplete (it says so itself), and
			// this one reads the VM table as it stands at the moment of the
			// claim. The address is only safe if BOTH agree.
			if holder != "" {
				return -1, fmt.Errorf("resume %s: guest IP %s was reserved for this sandbox but %s is running on it now — refusing to double-allocate", sandboxID, ip, holder)
			}
			if !commit {
				return idx, nil
			}
			// Taken for real now: the stopped holders stop being holders, so a
			// sibling that also carries this address hits the normal refusal
			// while this VM runs on it. Their CLAIMS (stopClaims) stay: when this
			// VM goes away allocIP must still not hand the address to a new box.
			delete(stoppedIPOwner, idx)
			usedIPs[idx] = true
			return idx, nil
		}
	}
	if usedIPs[idx] && !self {
		if holder != "" {
			return -1, fmt.Errorf("resume %s: guest IP %s is now held by sandbox %s on this host — refusing to double-allocate", sandboxID, ip, holder)
		}
		// Reserved with no tracked owner: either a live hypervisor recovery could
		// not rebuild (reserveIPsFromLiveCH holds those) or an in-flight create is
		// mid-launch. Both are real occupants; neither is ours to take.
		return -1, fmt.Errorf("resume %s: guest IP %s is already reserved on this host (live hypervisor or in-flight allocation) — refusing to double-allocate", sandboxID, ip)
	}
	if commit {
		usedIPs[idx] = true
	}
	return idx, nil
}

// egress is the sandbox's stored network policy as the control plane replayed it
// into the sandbox.start command, nil when it sent none. Passed down rather than
// looked up: see the note above applyEgressPolicyToTap for the race a
// sandbox-keyed side channel loses to a concurrent restore of the same sandbox.
//
// Test seam; production callers use loadAndResumeLocked under the lifecycle lock.
func loadAndResume(sandboxID string, egress *egresspolicy.Wire) (resumeIP string, retErr error) {
	unlock := lockSnapLifecycle(sandboxID)
	defer unlock()
	jailDir := filepath.Join(dataRoot, "vms", sandboxID)
	if err := recoverSnapshotRestoreTransaction(sandboxID, jailDir); err != nil {
		return "", fmt.Errorf("recover interrupted stop snapshot restore: %w", err)
	}
	return loadAndResumeLocked(sandboxID, egress)
}

// loadAndResumeLocked requires the sandbox's snapshot lifecycle lock. The
// sandbox.start handler uses it after checking/fetching the exact immutable
// generation under the same lock, so cleanup cannot enter between publication
// and CH readiness.
func loadAndResumeLocked(sandboxID string, egress *egresspolicy.Wire, fetchedWarms ...*fetchedFullWarm) (resumeIP string, retErr error) {
	resumeStartedAt := time.Now()
	// The caller owns the fence before this function reads or moves anything. A stop that is
	// still taking its upload clone is reading the live rootfs and the live
	// stop-snap dir; everything below either rewrites those (config.json), moves
	// them (the disk-only rename) or hands them to a guest that will. Waiting here
	// is bounded by that clone, never by its S3 upload — see snapStagingLocks.
	//
	// The barrier is the FIRST statement deliberately: a fence with statements
	// above it is one edit away from being useless, and the next thing added to a
	// resume is as likely to go at the top as anywhere else.
	timing := newResumePhaseRecorder("stop_snapshot_resume", sandboxID, "metadata_read")
	timing.startedAt = resumeStartedAt
	timing.setPhaseMS("snapshot_fence", time.Since(resumeStartedAt))
	defer func() {
		timing.emit(retErr)
		// What this resume restored, for the start's completion result.
		if retErr == nil {
			noteResumeRestore(sandboxID, timing.mode)
		}
	}()
	jailDir := filepath.Join(dataRoot, "vms", sandboxID)
	snapDir := filepath.Join(jailDir, "stop-snap")
	mb, err := os.ReadFile(filepath.Join(snapDir, "stop-meta.json"))
	if err != nil {
		return "", fmt.Errorf("read stop-meta: %w", err)
	}
	var meta stopSnapMeta
	if err := json.Unmarshal(mb, &meta); err != nil {
		return "", err
	}
	// Volume mounts of a memory image reopen at the same node paths before CH
	// restores. One whose final commit failed on another host cannot be paired
	// with this image here, so the start cold-boots on head instead.
	//
	// Same for a guest module disk this host lacks (guestkmod_disk.go). Decided
	// first, so volumes are never prepared for a restore that will not happen.
	if !meta.DiskOnly {
		if img := guestKmodDiskMissing(filepath.Join(snapDir, "config.json")); img != "" {
			log.Printf("[host-agent] sandbox %s: guest module disk %s is not on this host; cold-booting on head (memory image discarded)", sandboxID, img)
			meta.DiskOnly = true
		}
	}
	// The sync warm (joined before CH starts) reads only the memory image, so it
	// starts as soon as the image may be used and runs beside the volume reopen,
	// the network and the config setup instead of after them: prod 2026-10-30,
	// 12 GiB resumes spent warm 300-600 ms after network_setup + snapshot_config
	// ~150 ms; 2026-10-31, 8 GiB+ resumes still spent metadata_read ~49 ms
	// (volPrepareForRestore) before it began. A check below that discards the
	// image cancels it, so a cold boot does not share its disk with reads it will
	// never use. A resume that fails before the join leaves the read pages cached
	// for its retry; the warm stops at its budget either way.
	syncWarmDone := make(chan struct{})
	warmCancel := make(chan struct{})
	cancelWarm := sync.OnceFunc(func() { close(warmCancel) })
	var fetchedWarm *fetchedFullWarm
	if len(fetchedWarms) == 1 {
		fetchedWarm = fetchedWarms[0]
		defer fetchedWarm.join()
	}
	if meta.DiskOnly {
		fetchedWarm.join() // no speculative I/O survives into a disk-only boot
		close(syncWarmDone)
	} else if fetchedWarm.matches(snapDir) && resumeRestorePaused() {
		// Same full-data read as the fetch used to join before publication.
		// Paused CH may restore beside it; resumeAfterWarm joins before vCPUs.
		syncWarmDone = fetchedWarm.done
	} else {
		fetchedWarm.join() // mismatched inode or nonpaused mode cannot borrow it
		go func() {
			defer close(syncWarmDone)
			warmStopSnapMemorySyncUntil(sandboxID, snapDir, stopSnapSyncWarmBudget(), warmCancel)
		}()
	}
	if !meta.DiskOnly {
		if gone := volShareDetachedFromImage(sandboxID, snapDir); gone != "" {
			log.Printf("[host-agent] sandbox %s: node share %s of the memory image is not served on this host any more; cold-booting on the current mounts (memory image discarded)", sandboxID, gone)
			meta.DiskOnly = true
		}
		if gone := volDetachedFromImage(sandboxID, volReadMetas(snapDir)); gone != "" {
			log.Printf("[host-agent] sandbox %s: volume mount %s was detached while stopped but the memory image still has it mounted; cold-booting on the current mounts (memory image discarded)", sandboxID, gone)
			meta.DiskOnly = true
		}
	}
	// Refuse a doomed memory resume BEFORE the volume reopen below: reclaimGuestIP
	// further down would refuse it too, but only after volumes were prepared
	// and (on a cross-host start) after the whole snapshot was fetched.
	if !meta.DiskOnly {
		if err := precheckResumeIP(sandboxID, meta.IP); err != nil {
			return "", err
		}
	}
	if !meta.DiskOnly {
		vctx, vcancel := context.WithTimeout(context.Background(), 2*time.Minute)
		cold, why := volPrepareForRestore(vctx, sandboxID, snapDir)
		vcancel()
		if cold {
			// A volume never fails the start: the kept disk cold-boots, with
			// whatever volumes that boot can open.
			log.Printf("[host-agent] sandbox %s: %s; cold-booting on head (memory image discarded)", sandboxID, why)
			if perr := postGuestStateEvent(sandboxID, "volume-unflushed-cold-boot", why); perr != nil {
				log.Printf("[host-agent] sandbox %s: could not report the discarded memory image: %v", sandboxID, perr)
			}
			meta.DiskOnly = true
		}
	}

	// Rotate ch.log one-deep before this session spawns its CH. The log is
	// opened O_APPEND across CH sessions in the same jailDir, so a stale
	// "UFFD handler: prefault done" line from session N would falsely
	// confirm session N+1's prefault to pauseAndSave's snapshot-safety
	// gate (grep can't tell sessions apart). Rotation makes every ch.log
	// read session-scoped by construction; .prev keeps the prior session
	// for debugging. Verified: waitForUFFDPrefault is the only reader of
	// historical ch.log content — everything else only appends.
	_ = os.Rename(filepath.Join(jailDir, "ch.log"), filepath.Join(jailDir, "ch.log.prev"))

	// Disk-only stop (warm-fork origin — see stopSnapMeta.DiskOnly): there is
	// no memory image; cold-boot the kept rootfs. startVM reflink-clones its
	// rootfsPath into jailDir/rootfs.ext4, so move the kept disk aside first
	// (instant CoW; restored on failure so a retry is possible).
	if meta.DiskOnly {
		cancelWarm()
		fetchedWarm.join()
		timing.mode = "disk_only"
		timing.begin("disk_only_stage")
		src := filepath.Join(jailDir, "rootfs-resume-src.ext4")
		live := filepath.Join(jailDir, "rootfs.ext4")
		// Step 3 of rootfs_repair.go: the file about to be booted, whichever
		// of the two it is on this attempt, gets e2fsck'd while nothing has
		// it open.
		if _, err := os.Stat(live); err == nil {
			repairRootfsBeforeColdBoot(sandboxID, jailDir, live)
		} else if _, serr := os.Stat(src); serr == nil {
			repairRootfsBeforeColdBoot(sandboxID, jailDir, src)
		}
		if _, err := os.Stat(live); err == nil {
			if err := os.Rename(live, src); err != nil {
				return "", fmt.Errorf("disk-only resume: stage rootfs: %w", err)
			}
		} else if _, serr := os.Stat(src); serr != nil {
			return "", fmt.Errorf("disk-only resume: rootfs missing at %s", live)
		} // else: prior attempt already staged src — reuse it
		kernel := filepath.Join(dataRoot, "templates", "_kernel", "vmlinux")
		// Reuse the box's assigned cid (≤7 digits from allocVsockCid → the
		// pt-tap-<cid> name fits the 15-char IFNAMSIZ). Fallback to a BOUNDED
		// random for pre-Cid meta or an out-of-range value — never the old 2^30
		// range, whose 9-10 digit cid overflowed the tap name (→ setupTAP fail →
		// disk-only resume died after the tap-name change).
		cid := meta.Cid
		if cid < 3 || cid > 99999999 {
			cid = uint32(100 + rand.Int31n(1000000))
		}
		// Boot on the address the box stopped with. settleStoppedIP held it for
		// this sandbox at the stop, and only a resume onto it consumes that hold:
		// a cold boot on a fresh allocIP address left the old one reserved for a
		// box that no longer uses it, until the jail was deleted or the agent
		// restarted. When it is no longer ours (a live VM took it), drop this
		// box's claim and take a fresh one.
		ipIdx, ipErr := reclaimGuestIP(sandboxID, meta.IP)
		if ipErr != nil {
			log.Printf("[host-agent] sandbox %s: %v; cold-booting on a fresh address", sandboxID, ipErr)
			dropStoppedIPClaim(sandboxID)
			ipIdx = -1
		}
		rehold := func() {
			if ipIdx >= 0 {
				holdStoppedIP(sandboxID, ipIdx)
			}
		}
		vctx, vcancel := context.WithTimeout(context.Background(), 2*time.Minute)
		bootMounts := volTakeStart(sandboxID)
		// A volume whose device cannot be opened is left out, not the start
		// failed: only a root disk is needed to boot.
		verr := volPrepareBootDegrading(vctx, sandboxID, bootMounts)
		vcancel()
		if verr != nil {
			_ = os.Rename(src, live)
			rehold()
			return "", fmt.Errorf("disk-only resume: %w", verr)
		}
		timing.begin("disk_only_boot")
		// A burst VM's disk-only start boots its floor again (cpu_burst.go).
		noteBurstAsk(sandboxID, meta.CpuMax)
		defer noteBurstAsk(sandboxID, 0)
		bootOnce := func() (string, error) {
			ip, err := startVMAt(sandboxID, meta.Cpu, meta.RamMb, meta.Gpus, 0, kernel, src, cid, ipIdx, egress)
			if err != nil {
				return "", fmt.Errorf("disk-only resume boot: %w", err)
			}
			volReportRootWhileBooting(sandboxID) // as in sandbox.create
			timing.begin("guest_ready")
			if !waitForGuestReady(sandboxID, gpuReadyTimeout(meta.Gpus, meta.RamMb)) {
				return "", failedBoot(errGuestNotReadyDiskOnly, stopVMKeepDisk(sandboxID))
			}
			return ip, nil
		}
		ip, err := bootWithoutVolumesIfNotReady(sandboxID, bootOnce, func() {
			// The address went with the first VM's teardown: claimed again,
			// as a start would.
			if ipIdx, ipErr = reclaimGuestIP(sandboxID, meta.IP); ipErr != nil {
				dropStoppedIPClaim(sandboxID)
				ipIdx = -1
			}
		})
		if errors.Is(err, errGuestNotReadyDiskOnly) {
			volAbortBoot(sandboxID)
			return "", err
		}
		if err != nil {
			volAbortBoot(sandboxID)
			_ = os.Rename(src, live) // restore the disk for a retry
			rehold()
			return "", err
		}
		go startGuestNetKeepalive(sandboxID) // a cold boot, as in sandbox.create
		if refused := volAfterBoot(context.Background(), sandboxID, volBootFailStart); refused != nil && refused.mountFailed {
			// Never run with an empty directory where a volume should be; the
			// mounts are parked for the next start.
			kerr := stopVMKeepDisk(sandboxID)
			refused.closeDisks()
			return "", failedBoot(fmt.Errorf("disk-only resume: %w", refused.CodedError), kerr)
		}
		_ = os.Remove(src)
		// A start pulls each mount to the volume's latest version. These
		// devices opened at the head the control plane read when it sent the
		// start, or (an unflushed generation reopened with its overlays) at
		// the mount's own last state: neither is head once other writers
		// committed. Drive mounts catch up through the CP's volume.sync.
		// Once the control plane knows the mounts: after the completion that
		// carries their reports, when it does (vol_carry.go).
		pull := func() { volPullToHead(sandboxID, volBootPullTargets(bootMounts)) }
		if !volCarryAfter(sandboxID, pull) {
			go pull()
		}
		// (Cold boot = fully-resident memory. startVM already reset the ondemand
		// provenance for us — it owns that invariant for every cold-boot path.)
		timing.begin("post_ready")
		log.Printf("[host-agent] sandbox %s resumed DISK-ONLY (cold boot of kept rootfs, ip=%s)", sandboxID, ip)
		return ip, nil
	}
	timing.mode = "memory_snapshot"

	t := time.Now()
	// Per-step breadcrumb: each step logs elapsed-from-t0 so the next
	// failure points at the exact stuck phase (TAP / CH start /
	// api.sock-ready / resume / guest-ready) without strace.
	step := func(name string) {
		log.Printf("[host-agent] resume %s step=%s elapsed=%dms", sandboxID, name, time.Since(t).Milliseconds())
	}

	// Re-claim the IP slot, refusing it if the pool handed the address to
	// somebody else while this box was stopped. Keep the index so the error paths
	// below can put the reservation BACK: reclaim consumed the stop hold (see
	// settleStoppedIP), and a resume that then fails leaves the box exactly where
	// it was — stopped, on this host, with a stop-snap naming this address. The
	// address is still its own; simply releasing it re-opens the create-steals-it
	// window this fix closes, for the sandbox that has already proven it is
	// having trouble starting.
	timing.begin("network_setup")
	ipIdx, ipErr := reclaimGuestIP(sandboxID, meta.IP)
	if ipErr != nil {
		return "", ipErr
	}
	// The image will be restored: its mounts' reports go out beside it.
	volReportResumeWhileRestoring(sandboxID, snapDir)
	defer volAwaitBootReports(sandboxID)
	// CH's launcher starts now, behind a gate, so systemd builds its scope while
	// the network is set up instead of after it (chprelaunch.go): ~25 ms of every
	// resume. Its arguments are fixed paths, so they are known here.
	apiSock := filepath.Join(jailDir, "api.sock")
	// Restore mode = UFFD ONDEMAND on patched CH (v52.0 + upstream
	// cherry-pick 6ef9b586158e). Userfaultfd lazy-loads guest memory:
	// CH spawns a handler thread that drains source-file pages in the
	// background while the VM CPUs run, so the resume returns as soon
	// as CH parses the snapshot header instead of waiting for the full
	// memcpy. Measured: kortix-8GB resume falls from ~9 s (copy) to
	// ~700-900 ms (UFFD).
	//
	// The "long-running UFFD VM dies at 200 s" failure we attributed
	// to UFFD memory corruption in the previous investigation was in
	// fact the reconciler-reaper bug (reconciler.ts:307). On hosts
	// where CP→host:18048 is unreachable (waw-3 had no vsock-proxy
	// drop-in / mTLS cert, every ping timed out), the reaper unconditionally
	// flipped every idle sandbox to failed-start at t+3-4 min.
	// Fix landed 2026-05-28 in invmAgent.ts / reconciler.ts: tri-state
	// pingInvm distinguishes 'guest-dead' from 'host-unreachable' and
	// the reaper now only counts 'guest-dead' toward the 3-miss reap
	// threshold. With that fix, healthy UFFD-restored VMs survive
	// indefinitely.
	// -v: CH's default log level is WARN, but the snapshot-safety gate's
	// prefault confirmation ("UFFD handler: prefault done in …") is an
	// info!() line — without -v it NEVER reaches ch.log on ANY build, the
	// gate can't confirm, and every gated stop on a patched CH would wait
	// the full 240 s and then degrade to disk-only despite the prefault
	// having actually finished long before. Resume sessions only; ch.log
	// rotates per session so the extra verbosity stays contained.
	// Restored PAUSED (resumeRestorePaused): CH's own start-up overlaps the sync
	// warm, and the guest runs only once both are done (resumeAfterWarm below).
	paused := resumeRestorePaused()
	args := []string{
		"-v",
		"--api-socket", apiSock,
		"--restore", resumeRestoreArg(snapDir, paused),
		"--seccomp", "true",
	}
	chLog := openLogShared(jailDir, "ch.log")
	// A burst VM resumes weighted and capped as it was stopped (cpu_burst.go),
	// never above the vCPUs its image has; every other resume clears it.
	restoreBurst(sandboxID, meta.Cpu, meta.CpuMax, snapshotDirBootVcpus(snapDir))
	pre := prelaunchCH(sandboxID, meta.Cpu, meta.RamMb, args, chLog)
	if pre != nil {
		defer pre.abort() // every exit before the release; a no-op after it
	}
	// Sync a PRIVATE consumed-metadata replacement beside network setup. The
	// original is untouched on network failure. Cleanup joins before the caller
	// releases its lifecycle fence, even when preparation is still in flight.
	pendingConsume := prepareConsumedStopSnapAsync(snapDir)
	defer pendingConsume.discard()
	// Recreate TAP with the same name+MAC so the snapshot's net config matches,
	// clearing any zombie of the previous life first, and re-apply the network
	// policy onto it before CH is relaunched (prepareTapNetwork, side by side).
	//
	// The zombie clearing deletes the per-sandbox nft chain, so WITHOUT the
	// re-apply a stop→start hands a locked-down sandbox back its full open egress —
	// silently, with the control plane still reporting the restrictive policy. The
	// control plane replays metadata.network into this command's payload for
	// exactly this reason; the same hazard is why migration.ts replays it across a
	// host move.
	if linkErr, policyErr := prepareTapNetwork(sandboxID, meta.Tap, meta.Mac, meta.IP, egress, true); linkErr != nil || policyErr != nil {
		if ipIdx >= 0 {
			holdStoppedIP(sandboxID, ipIdx)
		}
		if linkErr != nil {
			return "", fmt.Errorf("setupTAP %s: %w", meta.Tap, linkErr)
		}
		return "", fmt.Errorf("re-apply network policy on start: %w", policyErr)
	}
	meterBindTap(sandboxID, meta.Tap, meta.IP)
	rcRelayEnsure(sandboxID, meta.IP)
	step("tap-ready")

	// Unlink stale unix sockets left behind by the previous CH process.
	// pauseAndSave SIGTERM/SIGKILLs CH but the kernel does NOT auto-unlink the
	// bound file path on process death, so the new CH's bind() fails with
	// EADDRINUSE and exits silently → "CH died unexpectedly" → failed-start.
	// This was causing every snapshot/restore round-trip on the /stop+/start
	// path to flip the sandbox to failed-start.
	_ = os.Remove(apiSock)
	_ = os.Remove(filepath.Join(jailDir, "vsock.sock"))

	// Drop any virtio-fs device from the restore config (see
	// rewriteSnapConfigForRestore for the CH --restore stall it causes) and
	// clear mergeable so legacy v51 stop-snaps restore.
	timing.begin("snapshot_config")
	if err := rewriteSnapConfigForRestore(filepath.Join(snapDir, "config.json"), vmRateLimitsFor(sandboxID)); err != nil {
		log.Printf("[host-agent] resume %s: rewrite snap config: %v", sandboxID, err)
	}
	step("config-ready")

	// Consume the memory image BEFORE the guest can run: resume=true lets CH
	// start the vCPUs on its own, and from then on the disk may move past the
	// image. Every failure below this point therefore leaves a disk-only stop
	// snapshot, and a retry cold-boots the kept rootfs. Failures above it never
	// launched the guest and keep the image resumable.
	undoConsume, cerr := pendingConsume.publish()
	if cerr != nil {
		teardownTAP(meta.Tap)
		if ipIdx >= 0 {
			holdStoppedIP(sandboxID, ipIdx)
		}
		return "", fmt.Errorf("mark stop snapshot memory image consumed: %w", cerr)
	}
	// Bulk-warm the memory image into the host page cache IN PARALLEL with the
	// CH spawn/resume below. The UFFD restore otherwise faults the guest's
	// working set page-by-page off disk; when the image has been evicted that
	// cold demand-paging is the whole resume tail (prod 2026-10-14: local resume
	// p50 2704 ms / p90 11.3 s, vs ~511 ms when the image is already hot, which
	// is the only reason relocation-via-fetch_snap resumes are fast). This
	// reproduces that warm cache locally. Fire-and-forget: it never blocks or
	// fails the resume, no-ops when there is no local image to warm, and backs
	// off under memory pressure (resume_prefault.go / _linux.go).
	// …but the async warm alone loses the race to the guest: resume=true starts
	// the vCPUs ~100-300 ms from here, and a freshly stopped image is 0 % resident
	// (resume_warm_sync_linux.go). The sync warm started before network_setup
	// reads the cold image's data within a budget; wait for it here. The async
	// WILLNEED below covers whatever the budget leaves.
	afterWarm := func() {
		if !resumeReadaheadAfterReady() {
			warmStopSnapMemoryAsync(sandboxID, snapDir)
		}
	}
	if !paused {
		timing.begin("memory_pagecache_warm")
		<-syncWarmDone
		afterWarm()
	}
	// The prefault on more than one thread when this host asks
	// (prefault_threads.go); before CH starts, which reads it. Never fails the resume.
	prefaultThreadsPrepare(sandboxID, jailDir, "stop-snap", false)
	timing.begin("hypervisor_spawn")
	var cmd *exec.Cmd
	if pre != nil {
		cmd, err = pre.release(args)
	} else {
		cmd, err = startCH(sandboxID, meta.Cpu, meta.RamMb, args, chLog)
	}
	if err != nil {
		if uerr := undoConsume(); uerr != nil {
			log.Printf("[host-agent] resume %s: CH never started but the memory image stays consumed (next start cold-boots the disk): %v", sandboxID, uerr)
		}
		teardownTAP(meta.Tap)
		if ipIdx >= 0 {
			holdStoppedIP(sandboxID, ipIdx)
		}
		return "", fmt.Errorf("ch start: %w", err)
	}
	step("ch-spawned")
	// The background prefault at SCHED_IDLE when this host asks (prefault_sched_idle.go).
	// Never fails the resume.
	startPrefaultSchedIdle(sandboxID, jailDir, cmd.Process.Pid, false)
	// Persist restore provenance BEFORE the VM is confirmed healthy: this
	// session's RAM is demand-paged, and pauseAndSave's snapshot-safety gate
	// must see that even if the host-agent restarts in between. Writing
	// early is the conservative direction — a marker on a dead VM is
	// harmless, a missing marker on a live ondemand VM is the bug. The
	// in-memory resumedOndemand field below covers the no-restart case.
	if werr := os.WriteFile(ondemandMarkerPath(jailDir), nil, 0644); werr != nil {
		log.Printf("[host-agent] resume %s: could not persist resumed-ondemand marker (gate still covered in-memory until agent restart): %v", sandboxID, werr)
	}
	// Track immediately so sweepOrphanCH doesn't reap us during the
	// api.sock-wait + resume window. The cid rides along so this VM's next stop
	// can persist it: a disk-only stop that loses it cold-boots on a random one.
	cid := meta.Cid
	if cid == 0 {
		cid = snapshotVsockCid(filepath.Join(snapDir, "config.json"))
	}
	epoch := bootEpochCounter.Add(1)
	vmsMu.Lock()
	vms[sandboxID] = &vmEntry{cmd: cmd, jailDir: jailDir, apiSock: apiSock, vsockCid: cid, tapName: meta.Tap, ip: meta.IP, mac: meta.Mac, cpu: meta.Cpu, ramMb: meta.RamMb, resumedOndemand: true, epoch: epoch}
	vmsMu.Unlock()
	wakePeerReconcileIfMember(sandboxID)
	go watchCHExit(sandboxID, cmd, epoch)
	// CH v52 binds api.sock several hundred ms before the HTTP server is
	// ready to handle requests. A simple file-existence poll lets ch-remote
	// connect into a half-initialized server and the client returns
	// HttpApiClient(MissingProtocol). Poll with ping until 2xx.
	timing.begin("hypervisor_api_ready")
	if err := waitCHAPIReady(sandboxID, apiSock, filepath.Join(jailDir, "ch.log"), cmd.Process.Pid); err != nil {
		return "", failedBoot(err, stopVMKeepDisk(sandboxID))
	}
	step("api-pingable")
	if paused {
		// The guest has not run yet. memory_pagecache_warm is now what is left of
		// the warm after CH's own start-up, which it overlapped.
		timing.begin("memory_pagecache_warm")
		err := resumeAfterWarm(apiSock, syncWarmDone, afterWarm, func() { timing.begin("hypervisor_resume") })
		if err != nil {
			return "", failedBoot(err, stopVMKeepDisk(sandboxID))
		}
	} else if out, err := func() ([]byte, error) {
		timing.begin("hypervisor_resume")
		return chAPIRequest(apiSock, 30*time.Second, http.MethodPut, "vm.resume")
	}(); err != nil {
		// A timeout means the VMM is wedged — fail fast (kill the half-resumed VM)
		// instead of falling through to a 30s waitForGuestReady that can't succeed
		// and would strand 'resuming'. A non-timeout "already running / not paused"
		// is benign (idempotent resume) and stays a warning.
		if strings.Contains(err.Error(), "VMM wedged") {
			return "", failedBoot(fmt.Errorf("resume: %w", err), stopVMKeepDisk(sandboxID))
		}
		if !strings.Contains(string(out), "VM is not Paused") && !strings.Contains(string(out), "Running") {
			log.Printf("[host-agent] resume warn: %s", out)
		}
	}
	openVsockSock(filepath.Join(jailDir, "vsock.sock"))
	step("ch-resumed")
	timing.begin("guest_ready")
	if !waitForGuestReady(sandboxID, 30*time.Second) {
		// Kill the half-resumed VM. Otherwise CH keeps running headless —
		// faulting in the full RAM image + running guest services, burning
		// ~1.5 cores with nobody managing it: it's tracked in vms[] so
		// sweepOrphanCH won't reap it, and watchCHExit never fires (CH never
		// exits). On a busy host this starves the next resume, which then also
		// times out and leaks another VM — a death spiral that saturates the
		// host (observed: 5+ failed-start kortix VMs at 150% CPU each, load 23
		// on a 12-core box). Keep the stop-snap on disk so /start can retry.
		return "", failedBoot(errors.New("guest not ready post-resume"), stopVMKeepDisk(sandboxID))
	}
	if resumeReadaheadAfterReady() {
		warmStopSnapMemoryAsync(sandboxID, snapDir)
	}
	// Re-arm the CH-v52 post-restore virtio-net RX-stall keepalive on THIS
	// session. The resume path previously relied solely on the 30 s
	// ensureNetKeepalives sweep, which can't help a guest that never reaches
	// ready inside the CP's window — start it inline now that the guest is up,
	// same as restoreClone/restoreVM do. guestSyncClock corrects the frozen
	// wall clock the restore leaves behind. Both best-effort.
	// Before the root disk thaws: a volume the image should have mounted and
	// does not must not leave the guest writing into its root disk in its
	// place. The stop-snap stays for a retried /start, and the mounts are
	// parked. The volumes themselves thaw first, or an older guest agent's
	// vol_mount waits out their freeze (volThawBeforeMountCheck).
	// One read-only probe of the guest decides, for all three steps, whether
	// its volumes are asked together or one at a time.
	volTogether := volResumeTogether(sandboxID, volReadMetas(snapDir))
	volThawBeforeMountCheck(sandboxID, snapDir, volTogether)
	if err := volEnsureMountedAfterRestore(sandboxID, snapDir, volTogether); err != nil {
		kerr := stopVMKeepDisk(sandboxID)
		volCloseAll(sandboxID, false)
		return "", failedBoot(fmt.Errorf("resume: %w", err), kerr)
	}
	if meta.FsFrozen {
		// The snapshot was taken with the root fs frozen (stop_quiesce.go). Thaw
		// before anything that could write; the guest's own watchdog is the
		// fallback, and until one of them fires every write in the guest blocks.
		if terr := thawGuestFS(sandboxID); terr != nil {
			log.Printf("[host-agent] sandbox %s: fs_thaw after resume failed (%v); the guest's own %dms watchdog thaws it — writes block until then", sandboxID, terr, stopFreezeHoldMs)
		} else {
			log.Printf("[host-agent] sandbox %s: guest fs thawed after resume (snapshot was I/O-quiescent)", sandboxID)
		}
	}
	volAfterRestore(sandboxID, snapDir, volTogether)
	guestSyncClock(sandboxID)
	// Off the critical path. This is a best-effort keepalive against the CH-v52
	// post-restore virtio-net RX stall: it dials and launches immediately either
	// way, and the only thing waiting for it bought was the guest-side settle
	// echo. That echo cost 500 ms of every /start — the whole resume took 739 ms
	// on us-east, of which 627 ms was this phase and ~40 ms the actual guest
	// readiness. Launch it and let the resume return (same shape as the sweep at
	// the bottom of snapshot.go, which has always started it in a goroutine).
	go startGuestNetKeepalive(sandboxID)
	// A guest booted before the disk-backed /tmp moves onto it (guest_tmp.go).
	go migrateGuestTmp(sandboxID)
	go applyGuestBaseline(sandboxID)
	timing.begin("post_ready")
	log.Printf("[host-agent] sandbox %s resumed from stop-snap in %dms (ip=%s)", sandboxID, time.Since(t).Milliseconds(), meta.IP)
	return meta.IP, nil
}

// waitForUFFDPrefault polls jailDir/ch.log until the patched CH's
// "UFFD handler: prefault done in" line shows up — meaning the
// background page-fault drain finished, guest RAM is fully resident,
// and a snapshot taken now will be COMPLETE. Returns true only on
// that confirmation; false on timeout.
//
// Callers (pauseAndSave's snapshot-safety gate) only invoke this when
// restore provenance says the session is an ondemand restore AND the
// binary capability probe says the marker can exist — so a false
// return means "CH is stuck or prefault genuinely didn't finish",
// and the caller degrades to a disk-only stop instead of snapshotting
// partially-resident memory. (The predecessor of this function
// returned nothing and let callers proceed on timeout — that fail-open
// is how braindead second-resume guests shipped.) ch.log is rotated
// per-session by loadAndResume, so the grep cannot match a previous
// session's marker.
//
// Cheap: one os.ReadFile of a small log per 200 ms, capped at the
// caller's deadline. The log only grows on CH events so reads are
// usually <2 KiB.
//
// The guest still runs during this wait, so a prefault at SCHED_IDLE
// (prefault_sched_idle.go) behind busy vCPUs could run out the budget and
// cost the guest its RAM: an unfinished prefault goes back to SCHED_OTHER
// before the wait starts.
func waitForUFFDPrefault(jailDir string, timeout time.Duration) bool {
	chLog := filepath.Join(jailDir, "ch.log")
	deadline := time.Now().Add(timeout)
	tStart := time.Now()
	raised := false
	for {
		if data, err := os.ReadFile(chLog); err == nil {
			if strings.Contains(string(data), "UFFD handler: prefault done") {
				log.Printf("[host-agent] UFFD prefault drained in %dms (jail=%s)", time.Since(tStart).Milliseconds(), jailDir)
				return true
			}
		}
		if !raised {
			prefaultSchedNormalBeforeWait(jailDir, 0, "the stop's snapshot gate")
			raised = true
		}
		if time.Now().After(deadline) {
			log.Printf("[host-agent] UFFD prefault NOT confirmed after %s (jail=%s) — caller degrades to disk-only stop", timeout, jailDir)
			return false
		}
		time.Sleep(200 * time.Millisecond)
	}
}

// resumeReadaheadAfterReady (PT_RESUME_READAHEAD_AFTER_READY=1) issues a
// resume's whole-image WILLNEED once the guest answers instead of just before
// CH starts. On a 12 GiB image that readahead is ~12 GB of reads queued in the
// same seconds the guest's first faults (the pages outside its hot set) read
// the same disk (prod .121 2026-10-30: issued 30.063-30.213, guest ready at
// 30.497). The hot set is already cached by the sync warm either way. Off by
// default until a paired canary shows guest_ready gains and no later-fault cost.
func resumeReadaheadAfterReady() bool { return os.Getenv("PT_RESUME_READAHEAD_AFTER_READY") == "1" }

// resumeRestorePaused: a stop-snapshot resume restores CH PAUSED and resumes it
// explicitly once the sync warm is done, instead of letting CH start the vCPUs
// itself (resume=true) after the warm was joined. CH's start-up (parse the
// snapshot, map and register guest memory: hypervisor_api_ready, prod
// 2026-11-10 p50 58 ms at 12 GiB, 24 ms at 1 GiB) then runs beside the warm
// (memory_pagecache_warm p50 74 ms at 12 GiB) instead of after it, and the
// guest still never runs on a cold image. The clone path has always restored
// this way (snapshot.go). PT_RESUME_RESTORE_PAUSED=0 is the old order.
func resumeRestorePaused() bool { return os.Getenv("PT_RESUME_RESTORE_PAUSED") != "0" }

// resumeRestoreArg is CH's --restore value for a stop-snapshot resume.
func resumeRestoreArg(snapDir string, paused bool) string {
	if paused {
		return "source_url=file://" + snapDir + ",memory_restore_mode=ondemand"
	}
	return "source_url=file://" + snapDir + ",resume=true,memory_restore_mode=ondemand"
}

// vmAlreadyRunning: CH refused a resume because the VM is running already.
// Only that refusal: "InvalidStateTransition(Created, Running)" also names
// Running and means the VM never started.
func vmAlreadyRunning(out string) bool {
	return strings.Contains(out, "InvalidStateTransition(Running,") || strings.Contains(out, "VM is not Paused")
}

// resumeAfterWarm releases a guest CH restored paused: it waits for the sync
// warm (only what is left of it), runs afterWarm (the async WILLNEED for the
// rest), then resumes the VM. Every error is fatal: a VM restored paused never
// runs on its own, so a lost resume would only time out as "guest not ready".
// An answer that the VM is already running is not an error.
func resumeAfterWarm(apiSock string, warmDone <-chan struct{}, afterWarm, beforeResume func()) error {
	<-warmDone
	if afterWarm != nil {
		afterWarm()
	}
	if beforeResume != nil {
		beforeResume()
	}
	out, err := chAPIRequest(apiSock, 30*time.Second, http.MethodPut, "vm.resume")
	if err == nil || (!strings.Contains(err.Error(), "VMM wedged") && vmAlreadyRunning(string(out))) {
		return nil
	}
	return fmt.Errorf("resume a VM restored paused: %w: %s", err, strings.TrimSpace(string(out)))
}

// failedBoot is why a boot failed, with what the kill of its VM answered: an
// answer that leaves out that the VM may still run reads as if it had ended.
func failedBoot(why, kill error) error {
	if kill == nil {
		return why
	}
	return fmt.Errorf("%w; its VM has not ended either: %v", why, kill)
}

// errGuestNotReadyDiskOnly: a disk-only resume's guest did not come ready.
var errGuestNotReadyDiskOnly = errors.New("guest not ready post-resume (disk-only boot)")

// bootWithoutVolumesIfNotReady runs boot, a cold boot that answers
// errGuestNotReadyDiskOnly when its guest does not come ready (the VM is torn
// down by then). A guest that did not come ready with volume disks attached
// gets one more boot without them (volLeaveOutOfBoot): a volume device that
// does not answer can hold up the guest's boot, and every start of the
// sandbox then failed alike (prod, after a guest wedge: 16 "guest not ready
// post-resume (disk-only boot)"). The sandbox runs, the volumes are reported
// left out, and the next start mounts them again. again runs before the
// second boot. A guest not ready without volumes either, or a boot with none
// to leave out, fails as before.
func bootWithoutVolumesIfNotReady(sandboxID string, boot func() (string, error), again func()) (string, error) {
	ip, err := boot()
	if !errors.Is(err, errGuestNotReadyDiskOnly) {
		return ip, err
	}
	if left, ok := resumeTimeLeft(sandboxID); ok && left < guestReadyTimeout()+resumeRebootMargin {
		log.Printf("[host-agent] sandbox %s: guest not ready with its volume disks attached; %s left of the start's deadline, too little to boot it again without them", sandboxID, left.Round(time.Second))
		return ip, err
	}
	if !volLeaveOutOfBoot(sandboxID, "the guest did not come ready with its volume disks attached") {
		return ip, err
	}
	log.Printf("[host-agent] sandbox %s: guest not ready with its volume disks attached; booting it again without them", sandboxID)
	if again != nil {
		again()
	}
	return boot()
}

// resumeDeadlines holds, per sandbox, the control plane's deadline for the
// start running loadAndResume (cmdExecDeadline): a step that would outlast it
// is not begun.
var resumeDeadlines sync.Map // sandboxID -> time.Time

// resumeRebootMargin is what a boot takes besides its wait for the guest.
var resumeRebootMargin = 20 * time.Second

// resumeTimeLeft is how long the start resuming sandboxID has left, when its
// deadline is known.
func resumeTimeLeft(sandboxID string) (time.Duration, bool) {
	v, ok := resumeDeadlines.Load(sandboxID)
	if !ok {
		return 0, false
	}
	return time.Until(v.(time.Time)), true
}
