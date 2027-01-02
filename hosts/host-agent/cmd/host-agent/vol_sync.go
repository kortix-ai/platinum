package main

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"path"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volgw"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// Drive-mode sync (volume.sync): bring a live mount up to the volume's head
// without swapping its disk.
//
//  1. Commit what the mount holds and wait for its merge, so head contains
//     it (a drive volume's merge keeps both versions of a file two writers
//     changed). M is the image the guest shows after that commit.
//  2. Diff M against head H. Every difference is someone else's change, or
//     a conflict copy of ours the merge placed beside a newer version.
//  3. Apply it inside the guest, file by file, through the agent's own file
//     verbs: atomic replace, mkdir, delete. Nothing is unmounted, so open
//     files and working directories never block it.
//  4. A path the guest changed after the commit in step 1 (it no longer
//     matches M) is the user's newer work and is left alone: the mount's
//     next commit carries it, and the merge keeps the newer write at the
//     path and the older one beside it. The sync itself never makes a
//     conflict copy (it made a second copy of every conflict the merge
//     had already kept). A SQLite database left so, or held open, keeps
//     the mount reported behind head, and the host syncs it again.
//  5. Every file written is recorded with vold as a copy of head's version
//     (Adopt), so the mount's next commit neither re-sends it as its own
//     change nor lets it replace anything newer. Files go in chunks, each
//     recorded before it is renamed into place: a sync cut short (its time
//     budget, a stop, a pull that wants the mount) keeps what it applied as
//     head's, leaves no temp files, and the next sync goes on from there
//     (vol_sync_chunk.go).

// volSyncRuns is the sync running on each mount. One runs at a time, and a
// sync that arrives meanwhile does not wait behind it: it asks the running
// one for another pass and finishes at once. Waiting, a burst of head moves
// queued one sync per move, each held its sandbox busy (a delete of it was
// deferred until the last gave up) and each spent the 2-minute timeout in
// line. A pass reads the newest head, so one more pass covers the burst.
var (
	volSyncMu   sync.Mutex
	volSyncRuns = map[string]*volSyncRun{}
)

type volSyncRun struct {
	sandboxID string
	cancel    context.CancelFunc
	again     bool // another sync arrived while this one ran
	ended     bool // the sandbox's delete cancelled it
	cut       bool // a stop cancelled it to snapshot the mount (volCutSync)
	detached  bool // a detach of the mount cancelled it (volCutSyncForDetach)
}

// volSyncMaxPasses bounds one run under a steady stream of head moves; a
// mount still behind after it is left to the next move or the reconcile.
const volSyncMaxPasses = 3

// volSynced is, per mount, what the last sync wrote at each path: head's
// vid and the file's stat line right after. A path that still has both is
// already head's version, and is not written again. (The diff runs from the
// mount's last commit, which a sync's own writes may not be in yet.)
var volSynced sync.Map // mountID -> map[string]volSyncedFile

// volSyncedForget drops a mount's synced files once the mount has closed:
// its final commit holds what they describe, and its next open starts from a
// commit, as after an agent restart (the map is memory only). Kept, every
// mount a host ever had held one entry per path a sync wrote into it.
func volSyncedForget(mountID string) {
	volSynced.Delete(mountID)
	volSwapMu.Lock()
	delete(volSwapStates, mountID)
	volSwapMu.Unlock()
}

// volOwnCopy reports whether the guest holds exactly the copy an earlier sync
// (or change-log batch) wrote at p, untouched since: same stat line as right
// after its rename.
func volOwnCopy(done map[string]volSyncedFile, p string, l volLocal) bool {
	d, ok := done[p]
	return ok && l.exists && !l.isDir && l.raw != "" && d.raw == l.raw
}

// volSyncHolds names each sync's commit hold, so one ending releases its own.
var volSyncHolds atomic.Uint64

type volSyncedFile struct {
	vid [16]byte
	raw string
	// fam: for a SQLite database, the vids of head's database, -wal and
	// -journal whose committed content the sync wrote (vol_sync_sqlite.go).
	fam [3][16]byte
}

func volCmdSync(ctx context.Context, payload json.RawMessage) (any, error) {
	p, err := volParseApplyTarget("volume.sync", payload)
	if err != nil {
		return nil, err
	}
	volSyncMu.Lock()
	if r := volSyncRuns[p.MountID]; r != nil {
		r.again = true
		volSyncMu.Unlock()
		return map[string]any{"coalesced": true}, nil
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	run := &volSyncRun{sandboxID: p.SandboxID, cancel: cancel}
	volSyncRuns[p.MountID] = run
	volSyncMu.Unlock()
	behind, stalled := false, false
	defer func() {
		volSyncMu.Lock()
		delete(volSyncRuns, p.MountID)
		volSyncMu.Unlock()
		if !stalled {
			volSyncStallEnd(p.MountID)
		}
		volSyncFollowUp(p.SandboxID, p.MountID, behind)
	}()
	var res map[string]any
	for pass := 1; ; pass++ {
		start, read := time.Now(), volLogReadMark(p.MountID)
		res, err = volSync(ctx, p.SandboxID, p.MountID)
		if applied, _ := res["appliedCommitId"].(string); err == nil && applied != "" {
			// Head's changes are in, but for paths the log or the guest holds
			// newer (behind): what the log read before the sync started is
			// head's already, or comes with the next head move
			// (vol_logsettle.go).
			volSyncNoteApplied(p.MountID, applied)
			if n := volLogDropSuperseded(p.MountID, read); n > 0 {
				log.Printf("[host-agent] %s: volume.sync %s: dropped %d change-log entries put off from before the sync", p.SandboxID, p.MountID, n)
			}
			if res["behind"] == nil {
				// At head, with everything the log did before start in the
				// commit it diffed.
				volSyncAtHead(p.MountID, start)
			}
		}
		volSyncMu.Lock()
		again := run.again && !run.ended && !run.cut && pass < volSyncMaxPasses
		run.again = false
		ended, cut, detached := run.ended, run.cut, run.detached
		volSyncMu.Unlock()
		if ended {
			// The delete commits and closes the mount itself.
			return map[string]any{"skipped": "sandbox_deleting"}, nil
		}
		if detached {
			// The mount is going away; a view stopped part way is retraced
			// by the next catch-up if the detach is refused.
			return map[string]any{"skipped": "mount_detaching"}, nil
		}
		if cut {
			// A stop is snapshotting the mount; what this sync applied is
			// recorded, and the resume (or the next head move) goes on.
			return map[string]any{"skipped": "sandbox_stopping"}, nil
		}
		if d, retry := volSyncDeferred(err); !again || d != "" && retry {
			// A deferral this host retries itself ends the run: the
			// follow-up covers the sync that coalesced, and another pass
			// now runs into the same stall.
			break
		}
	}
	if err != nil && (errors.Is(err, errVolMountGone) || volMountEnded(p.SandboxID, p.MountID, 0)) {
		// The sandbox stopped or was deleted, or the mount was detached or
		// moved to another generation, while this sync waited or ran: the
		// close committed what the mount held, and whatever serves the
		// volume next mounts at head. Nothing is behind and nothing failed.
		log.Printf("[host-agent] %s: volume.sync %s: mount ended under the sync (%v); nothing to sync", p.SandboxID, p.MountID, err)
		volLogSettle(p.SandboxID, p.MountID, false)
		return map[string]any{"skipped": "mount_ended"}, nil
	}
	behind = err == nil && res["behind"] != nil
	if err != nil && volViewLogPending(p.MountID) {
		// A read-only view still owes paths the log recorded: nothing but
		// its own catch-ups settles them (head may never move again), so a
		// failed one is retried like one that came back behind.
		behind = true
	}
	if errors.Is(err, errVolSyncStalled) {
		if since, giveUp := volSyncStall(p.MountID); giveUp {
			// A stall that does not end is a failure after all: it pages
			// once, and the minute reconcile goes on from here.
			return nil, fmt.Errorf("sync: stalled for %s of syncs in a row; the last: %v", since.Round(time.Second), err)
		}
		stalled = true
	}
	if d, again := volSyncDeferred(err); d != "" {
		// A log line, not a failure: the command ends done.
		log.Printf("[host-agent] %s: volume.sync %s deferred (%s): %v", p.SandboxID, p.MountID, d, err)
		behind = behind || again
		return map[string]any{"deferred": d}, nil
	}
	return res, err
}

// volSyncDeferred names a sync that gave up on a transient state of the
// control plane: a deferral, never a failure (a failed volume.sync pages).
// again is set when this host must schedule the next try itself.
func volSyncDeferred(err error) (deferred string, again bool) {
	switch {
	case errors.Is(err, errVolSyncUnsettled):
		// The mount's own commit is still merging. When it lands the head
		// moves and the CP sends this mount another sync (and the minute
		// reconcile backs that up). A merge that never lands is reported by
		// the merge alerts, not here.
		return "unsettled", false
	case errors.Is(err, errVolSyncYielded):
		// The detach, pull or stop it let go first decides what the mount
		// shows next. A mount that is still live afterwards (a refused
		// detach) is behind, so this host tries again itself.
		return "yielded", true
	case errors.Is(err, errVolHeadDerivingQueued):
		// Nothing newer than the mount to apply until the head's sub_path
		// image is derived, and the CP sends a sync once it is (and the
		// minute reconcile backs that up): no retry of this host's own.
		return "deriving", false
	case errors.Is(err, errVolHeadDeriving):
		// The CP was still deriving the sub_path image of head past the head
		// read's own wait. Head will not move for it, so the host tries again
		// itself (and the minute reconcile backs that up).
		return "deriving", true
	case errors.Is(err, errVolSyncStalled):
		// A wait before the apply (the commit's merge, the hold behind a
		// commit in flight, a head read, the guest's agent) outlasted its
		// budget, or a look at the guest's files failed: the control plane, a
		// merge or the guest stalled. What was applied by then is on record, so
		// the host tries again itself, backing off (and the minute reconcile
		// backs that up).
		return "stalled", true
	case errors.Is(err, errVolHeadBusy):
		// The CP was stalled or shedding load past the head read's budget.
		// Head need not move for it, so the host tries again itself, backing
		// off (and the minute reconcile backs that up).
		return "cp_busy", true
	}
	return "", false
}

// volViewYieldEvery: files a read-only view's catch-up stages between two
// yields of its file gate to the change log.
const volViewYieldEvery = 32

// volSyncHeldWait is how long a sync's last settle try waits, with the
// mount's commits held, for head to take the mount's newest commit. Every
// write the guest makes meanwhile waits too, and a busy writer always has a
// commit merging: up to 20 s held at a head move kept a hot writer's commits
// (and so every other mount's view of its writes) back that long. It never
// waits more than two seconds held, drive log or not. The tries before it
// wait unheld, and a sync that still gives up is retried by the next head
// move (the mount's own merge landing is one) or the minute reconcile.
const volSyncHeldWait = 2 * time.Second

// volSyncRetries is, per mount, the follow-up sync of one that left a SQLite
// database behind. A reader that opens the database once a second holds it
// only now and then, so a retry soon after finds it free; one that keeps it
// open is retried ever less often, up to volSyncRetryMax.
var (
	volSyncRetryMu sync.Mutex
	volSyncRetries = map[string]*volSyncRetry{}
)

type volSyncRetry struct {
	delay time.Duration
	timer *time.Timer
}

var (
	volSyncRetryMin = 2 * time.Second
	volSyncRetryMax = 30 * time.Second
)

// volSyncRetryRun runs a follow-up sync (a variable for tests).
var volSyncRetryRun func(sandboxID, mountID string)

func init() {
	volSyncRetryRun = func(sandboxID, mountID string) {
		payload, _ := json.Marshal(map[string]string{"sandboxId": sandboxID, "mountId": mountID})
		_, _ = volCmdSync(context.Background(), payload)
	}
}

// volSyncFollowUp schedules the mount's next sync when this one left a
// database behind, backing off each time it still does, and drops the
// schedule when a sync ends otherwise (at head, failed, or the mount ended:
// a failure leaves the mount behind for the minute reconcile).
func volSyncFollowUp(sandboxID, mountID string, behind bool) {
	volSyncRetryMu.Lock()
	defer volSyncRetryMu.Unlock()
	r := volSyncRetries[mountID]
	if r != nil {
		r.timer.Stop()
	}
	if !behind {
		delete(volSyncRetries, mountID)
		return
	}
	if r == nil {
		r = &volSyncRetry{delay: volSyncRetryMin}
		volSyncRetries[mountID] = r
	} else {
		r.delay *= 2
		if r.delay > volSyncRetryMax {
			r.delay = volSyncRetryMax
		}
	}
	run := volSyncRetryRun // read here, not when the timer fires
	r.timer = time.AfterFunc(r.delay, func() { run(sandboxID, mountID) })
}

// volCancelSyncs cancels the syncs running on a sandbox's mounts, for its
// delete, and reports whether there were any.
func volCancelSyncs(sandboxID string) bool {
	volSyncMu.Lock()
	defer volSyncMu.Unlock()
	found := false
	for _, r := range volSyncRuns {
		if r.sandboxID == sandboxID {
			r.ended = true
			r.cancel()
			found = true
		}
	}
	return found
}

// volCutSync cancels the sync running on mountID, for a stop that waited
// for it past a chunk boundary: a sync must never apply across the stop's
// freeze and commit, which then carried copies it had not recorded yet as the
// mount's own changes (a tree another mount had moved away stayed on this one).
func volCutSync(mountID string) {
	volSyncMu.Lock()
	defer volSyncMu.Unlock()
	if r := volSyncRuns[mountID]; r != nil {
		r.cut = true
		r.cancel()
	}
}

// volCutSyncForDetach cancels the sync running on mountID for a detach of
// that mount: whatever it would still apply goes nowhere once the mount is
// gone. Reports whether one was running.
func volCutSyncForDetach(mountID string) bool {
	volSyncMu.Lock()
	defer volSyncMu.Unlock()
	if r := volSyncRuns[mountID]; r != nil {
		r.detached = true
		r.cancel()
		return true
	}
	return false
}

// volDetachSyncGrace is how long a detach waits on the sandbox's device lock
// before it cuts a sync of its own mount (volLockForDetach).
var volDetachSyncGrace = 2 * time.Second

// volLockForDetach takes sandboxID's device lock (volPullLocks) for a detach
// of mountID. A read-only view's catch-up (volSyncView) holds that lock for
// its whole apply and has no chunk boundary where a waiting detach could go
// first, so a detach still waiting after grace cuts the sync of its own
// mount. 2026-11-17 (prod node-6): a /drives/me detach waited out a 56 s
// catch-up of 3,431 files, the control plane answered 202 after 20 s, and
// the caller's remount got 409 while the detach was still queued behind it.
// A pull holding the lock is waited for, as before.
func volLockForDetach(ctx context.Context, sandboxID, mountID string, grace time.Duration) (unlock func(), err error) {
	v, _ := volPullLocks.LoadOrStore(sandboxID, &sync.Mutex{})
	mu := v.(*sync.Mutex)
	start, cut := time.Now(), false
	for !mu.TryLock() {
		if !cut && time.Since(start) >= grace {
			cut = true
			if volCutSyncForDetach(mountID) {
				log.Printf("[host-agent] %s: detach of %s cut the drive sync holding the device lock after %s", sandboxID, mountID, time.Since(start).Round(time.Millisecond))
			}
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(20 * time.Millisecond):
		}
	}
	return mu.Unlock, nil
}

// volMountEnded reports whether the mount no longer serves this sandbox's
// running VM: vold forgot it (a clean close retires it at once) or holds it
// closed and flushing, it belongs to another sandbox, the sandbox is not
// running on this host, or (gen > 0) it moved on from generation gen.
func volMountEnded(sandboxID, mountID string, gen int) bool {
	c := volClient()
	if c == nil {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	mi, err := c.Mount(ctx, mountID, 0)
	if errors.Is(err, vold.ErrNotFound) || errors.Is(err, vold.ErrClosed) {
		return true
	}
	if err != nil {
		return false
	}
	return mi.Closed || mi.SandboxID != sandboxID || (gen > 0 && mi.Generation != gen) || !volSandboxRunning(sandboxID)
}

// volSandboxRunning reports whether the sandbox's VM is on this host.
func volSandboxRunning(sandboxID string) bool {
	vmsMu.Lock()
	defer vmsMu.Unlock()
	_, ok := vms[sandboxID]
	return ok
}

// volSyncUnsettledMsg is the give-up of a sync whose mount's own commit is
// still merging: a deferral the next head move retries, never a failure.
const volSyncUnsettledMsg = "sync: this mount's last commit is still merging; retrying"

var errVolSyncUnsettled = &vold.CodedError{Code: "commit_failed", Msg: volSyncUnsettledMsg, Retryable: true}

// errVolSyncYielded is a sync that let a detach, a pull or a stop have the
// mount before it applied anything: a deferral, never a failure.
var errVolSyncYielded = &vold.CodedError{Code: "commit_failed", Msg: "sync: yielded the mount to a detach, pull or stop before applying anything", Retryable: true}

// errVolSyncStalled is a sync whose commit, commit hold or head read ran
// out of its budget before the sync applied anything: a control plane whose
// database stalled holds the commit's merge, the commit in flight the hold
// waits behind, and the head read. Or the guest did not say what files it has
// (statAll). A deferral, never a failure.
var errVolSyncStalled = &vold.CodedError{Code: "unavailable", Msg: "sync: a wait before the apply outlasted its budget", Retryable: true}

// volSyncCommitBudget bounds the sync's commit and its merge wait. The
// hold, which waits out a commit in flight, waits until volSyncApplyReserve
// before the sync's deadline: a healthy commit uploading gigabytes can take
// minutes, while one a stalled control plane keeps in flight makes the sync
// give up with nothing applied and the reserve still left for the apply.
// (Variables for tests.)
var (
	volSyncCommitBudget = 2 * time.Minute
	volSyncApplyReserve = time.Minute
)

// volSyncHoldCtx bounds the sync's hold: up to volSyncApplyReserve before
// the sync's deadline.
func volSyncHoldCtx(ctx context.Context) (context.Context, context.CancelFunc) {
	if dl, ok := ctx.Deadline(); ok {
		return context.WithDeadline(ctx, dl.Add(-volSyncApplyReserve))
	}
	return context.WithCancel(ctx)
}

// volSyncStalled is err as errVolSyncStalled when a wait of the sync's own
// ran out (a budget, or the sync's deadline), else nil.
func volSyncStalled(err error) error {
	if errors.Is(err, context.DeadlineExceeded) {
		return fmt.Errorf("%w (%v)", errVolSyncStalled, err)
	}
	// The guest writes faster than its device takes it, and its commit was
	// not taken rather than freezing it (vold.ErrCodeGuestWritingHard): the
	// same wait-and-retry as a commit that ran out of time.
	var ce *vold.CodedError
	if errors.As(err, &ce) && ce.Code == vold.ErrCodeGuestWritingHard {
		return fmt.Errorf("%w (%v)", errVolSyncStalled, err)
	}
	return nil
}

// volSyncStallFor: syncs of a mount deferred "stalled" in a row for this
// long fail instead, once (a variable for tests). A stall that long (a
// merge that never lands, a commit stuck behind a guest that does not
// answer) is not the control plane catching its breath.
var volSyncStallFor = 5 * time.Minute

var (
	volSyncStallMu sync.Mutex
	volSyncStalls  = map[string]time.Time{} // mountID -> its first stall in a row
)

// volSyncStall records a stalled sync of mountID: how long the mount has
// stalled, and whether that is past volSyncStallFor (which starts it over).
func volSyncStall(mountID string) (time.Duration, bool) {
	volSyncStallMu.Lock()
	defer volSyncStallMu.Unlock()
	first, ok := volSyncStalls[mountID]
	if !ok {
		volSyncStalls[mountID] = time.Now()
		return 0, false
	}
	since := time.Since(first)
	if since < volSyncStallFor {
		return since, false
	}
	delete(volSyncStalls, mountID)
	return since, true
}

// volSyncStallEnd ends mountID's stalls in a row: a sync ended otherwise.
func volSyncStallEnd(mountID string) {
	volSyncStallMu.Lock()
	delete(volSyncStalls, mountID)
	volSyncStallMu.Unlock()
}

// volSyncYieldPoll is how often a waiting sync looks for someone wanting
// its mount's gate (a variable for tests).
var volSyncYieldPoll = 25 * time.Millisecond

// volSyncYieldable returns ctx cancelled as soon as someone waits for
// mountID's gate (volMountOpWanted), whether that is what ended it, and the
// end of the watch (idempotent; a watch ended keeps its answer).
func volSyncYieldable(ctx context.Context, mountID string) (context.Context, func() bool, func()) {
	wctx, cancel := context.WithCancel(ctx)
	var wanted atomic.Bool
	stop, exited := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(exited)
		t := time.NewTicker(volSyncYieldPoll)
		defer t.Stop()
		for {
			select {
			case <-stop:
				return
			case <-wctx.Done():
				return
			case <-t.C:
				if volMountOpWanted(mountID) {
					wanted.Store(true)
					cancel()
					return
				}
			}
		}
	}()
	var once sync.Once
	end := func() {
		once.Do(func() {
			close(stop)
			<-exited
			cancel()
		})
	}
	return wctx, wanted.Load, end
}

// volSyncTimeout bounds one sync end to end: a sync that cannot finish
// (a merge that does not land, a guest that does not answer) gives up and
// the next head move or the minute reconcile tries again.
const volSyncTimeout = 4 * time.Minute

func volSync(ctx context.Context, sandboxID, mountID string) (_ map[string]any, err error) {
	ctx, cancel := context.WithTimeout(ctx, volSyncTimeout)
	defer cancel()
	gen := 0 // the generation this sync works on, once read
	defer func() {
		// A failure of a mount that ended under the sync (closed by a stop,
		// a delete or a detach, or swapped to a new generation) is not one.
		if err != nil && !errors.Is(err, errVolMountGone) && !errors.Is(err, errVolSyncUnsettled) && !errors.Is(err, errVolSyncYielded) && volMountEnded(sandboxID, mountID, gen) {
			err = fmt.Errorf("%w (%v)", errVolMountGone, err)
		}
	}()
	steps := newVolSteps()
	var applied, conflicts, kept int
	behind := 0 // SQLite databases left at the guest's version, and earlier copies not yet committed
	start, partial := time.Now(), false
	defer func() {
		more := ""
		if partial {
			more = " partial=true"
		}
		log.Printf("[perf] %s volume.sync %s applied=%d conflicts=%d kept=%d%s%s", sandboxID, mountID, applied, conflicts, kept, more, steps)
	}()
	c := volClient()
	gw := volGW.Load()
	if c == nil || gw == nil {
		return nil, errVolUnavailable
	}
	mi, err := c.Mount(ctx, mountID, 0)
	if errors.Is(err, vold.ErrNotFound) {
		return nil, errVolMountGone
	}
	if err != nil {
		return nil, err
	}
	volLogRestore(mi)
	if mi.SandboxID != sandboxID || mi.Closed {
		return nil, fmt.Errorf("%w: mount %s is not live on %s", errVolMountGone, mountID, sandboxID)
	}
	gen = mi.Generation
	if mi.ReadOnly {
		// Nothing to push. A read-only view catches up file by file under the
		// guest's feet; a mount shown in place can only swap its disk.
		return volSyncView(ctx, sandboxID, mi, steps, &applied)
	}

	// A pull swaps this mount's disk; it never runs under a sync. Waiting
	// for one may have moved the mount to another generation: read it again.
	defer volMountOpOnly(mountID)()
	if mi, err = c.Mount(ctx, mountID, 0); err != nil {
		return nil, err
	}
	if mi.SandboxID != sandboxID || mi.Closed || mi.ReadOnly || mi.Generation != gen {
		return nil, fmt.Errorf("%w: mount %s is not live on %s", errVolMountGone, mountID, sandboxID)
	}
	unapply := volFileGate(mountID)
	volSyncLeftovers(ctx, c, sandboxID, mi)
	unapply()

	// Until head is read the sync has applied nothing, and all it does is
	// wait: for its commit's merge, then for head to settle (up to four
	// tries). A detach, a pull or a stop that wants the mount's gate
	// meanwhile gets it now instead of after those waits (a detach of a hot
	// writer's mount waited out a minute of them). The commit itself still
	// lands: vold runs it whatever its caller does.
	wctx, yielded, endYield := volSyncYieldable(ctx, mountID)
	defer endYield()

	// 1. Commit, and wait for it to be in head. Always: the device can look
	// clean while the guest still holds writes in its page cache, and the
	// commit's guest sync is what brings them down (a no-op commit is cheap).
	m := mi.BaseRef
	cctx, ccancel := context.WithTimeout(wctx, volSyncCommitBudget)
	res, err := c.Commit(cctx, mountID, mi.Generation, vold.CommitOpts{Reason: "sync", WaitMerge: true})
	ccancel()
	if err != nil {
		if yielded() {
			return nil, errVolSyncYielded
		}
		if serr := volSyncStalled(err); serr != nil {
			return nil, serr
		}
		return nil, err
	}
	if res.Ref != nil {
		m = *res.Ref
	}
	steps.mark("commit")
	// Head is read with the mount's commits held: a commit landing before
	// head is read would make M older than this mount's newest commit, and
	// head's copy of a file the guest changed and then removed would read as
	// newer than the removal and be written back. Once head is read, a
	// newer commit of this mount is in no head this sync applies, so it is
	// only the guest's change since M, which every guarded step leaves
	// alone. The copies themselves go in under a hold per step (volStepHold),
	// never while they are staged: the writer's own commits keep their
	// cadence while other mounts' changes arrive.
	holder := fmt.Sprintf("sync:%d", volSyncHolds.Add(1))
	held := false
	unhold := func() {
		if !held {
			return
		}
		held = false
		rctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = c.HoldAs(rctx, mountID, mi.Generation, holder, 0)
	}
	defer unhold()
	var hr vold.HeadResp
	for try := 1; ; try++ {
		// The hold waits out a commit in flight, which a stalled control
		// plane can keep in flight for minutes.
		hctx, hcancel := volSyncHoldCtx(ctx)
		err := c.HoldAs(hctx, mountID, mi.Generation, holder, vold.MaxHold)
		hcancel()
		if err != nil {
			// The hold the daemon still grants once that commit ends must
			// not come back: release it (a release never waits).
			held = true
			unhold()
			if serr := volSyncStalled(err); serr != nil {
				return nil, serr
			}
			return nil, fmt.Errorf("sync: hold commits: %w", err)
		}
		held = true
		if now, err := c.Mount(ctx, mountID, 0); err != nil {
			return nil, err
		} else if now.Generation != mi.Generation || now.Closed {
			return nil, fmt.Errorf("%w: mount %s changed under the sync", errVolMountGone, mountID)
		} else if now.BaseRef.CommitID != "" && now.BaseRef.CommitID != m.CommitID {
			m = now.BaseRef
		}
		// Head must contain M: a commit of this mount still waiting to
		// merge (a background commit, or one before it) would make the
		// mount's newest files read as deleted by head. The last try waits
		// for it held; the ones before wait unheld, so a writer's commit
		// that landed after the sync's own is not waited for under a hold.
		wait := time.Duration(0)
		if try == volSyncSettleTries {
			wait = volSyncHeldWait
		}
		// From M: a sub_path mount's head read is never held while the
		// head's image is derived. It is answered with the head's image, an
		// earlier head's that contains M, or, when the folder has no image
		// newer than M yet, after waiting a few seconds at most for the
		// derivation in flight (a delta: it lands well within that). The
		// commits stay held meanwhile; a writer's sync waits for that one
		// derivation instead of ending empty and committing again.
		hr, err = (volCP{}).AwaitSettledHead(wctx, mountID, m.CommitID, wait)
		if yielded() {
			return nil, errVolSyncYielded
		}
		if err == nil && hr.Head.ImageSha == "" && !hr.Deriving {
			err = errors.New("no head image")
		}
		if serr := volSyncStalled(err); serr != nil {
			return nil, serr
		}
		if err != nil {
			return nil, fmt.Errorf("sync: head: %w", err)
		}
		if !hr.Unsettled {
			if hr.Deriving {
				return nil, errVolHeadDerivingQueued
			}
			break
		}
		if try == volSyncSettleTries {
			// The next head move or the minute reconcile retries.
			return nil, errVolSyncUnsettled
		}
		unhold()
		if _, err := (volCP{}).AwaitSettledHead(wctx, mountID, m.CommitID, 20*time.Second); err != nil {
			if yielded() {
				return nil, errVolSyncYielded
			}
			if serr := volSyncStalled(err); serr != nil {
				return nil, serr
			}
			return nil, fmt.Errorf("sync: head: %w", err)
		}
	}
	// From here the sync writes into the guest, and lets the gate go only
	// between its chunks (volMountOpWanted below).
	endYield()
	unhold()
	steps.mark("hold")
	// The guest's files are read (the log's records, the stat of every
	// path) before this sync takes the file gate, and change-log batches go
	// on meanwhile and on every yield: what they touch from here on is left
	// to the next sync (logTouched), which they make one (behind).
	logTouched, logTouchedAny, untrack := volLogTrack(mountID)
	defer untrack()
	sh := &volStepHold{ctx: ctx, c: c, mountID: mountID, gen: mi.Generation}
	defer sh.release()
	h := hr.Head
	out := map[string]any{"mountedCommitId": h.CommitID, "applied": 0, "conflicts": 0}
	if hr.Behind {
		// The head's own image is still being derived: this sync catches the
		// mount up to an earlier head's, and the control plane sends the next
		// one once the head's is there.
		out["headCommitId"] = hr.HeadCommitID
		log.Printf("[host-agent] %s: volume.sync %s: head %s is still being derived; syncing to %s meanwhile", sandboxID, mountID, hr.HeadCommitID, h.CommitID)
	}
	if h.CommitID == m.CommitID || h.IndexSha == m.IndexSha {
		volSyncApplied(out, h.CommitID, hr.Behind)
		return out, nil
	}
	steps.mark("head")

	// 2. What head has that the guest does not.
	st := gw.BlockStore()
	mIdx, err := volimg.LoadIndex(ctx, st, mi.OrgID, mi.VolumeID, volimgRef(m))
	if err != nil {
		return nil, fmt.Errorf("sync: mount index: %w", err)
	}
	hIdx, err := volimg.LoadIndex(ctx, st, mi.OrgID, mi.VolumeID, volimgRef(h))
	if err != nil {
		return nil, fmt.Errorf("sync: head index: %w", err)
	}
	_ = volimg.PrefetchDiff(ctx, mIdx, hIdx)
	changes, err := volimg.Diff(ctx, mIdx, hIdx)
	if err != nil {
		return nil, fmt.Errorf("sync: diff: %w", err)
	}
	steps.mark("diff")
	// Paths the drive change log brought further than head has yet.
	changes, logHeld := volLogHoldBack(mountID, changes, volLogHoldClock(time.Now(), hr.Behind))
	remade := volLogRemadeFolders(changes, mi.LogApplied)
	changes = volDropDirTimes(changes, remade)
	changes = volSyncIgnored(ctx, sandboxID, mi, gw, hIdx, h, changes)
	if len(changes) == 0 && logHeld == 0 {
		volSyncApplied(out, h.CommitID, hr.Behind)
		return out, nil
	}
	var hImg *volimg.ImageMap
	img := func() (*volimg.ImageMap, error) {
		if hImg == nil {
			x, err := volimg.LoadImage(ctx, st, mi.OrgID, mi.VolumeID, volimgRef(h))
			if err != nil {
				return nil, err
			}
			hImg = x
		}
		return hImg, nil
	}

	// 3/4. Apply: writes (folders shallowest first, files oldest first),
	// then deletes deepest first (volSyncLateDels).

	g := volGuestFS{sandboxID: sandboxID, mountID: mountID, root: mi.MountPath, stepHold: sh.step, held: &sh.held}
	var mImg *volimg.ImageMap
	mountImg := func() (*volimg.ImageMap, error) {
		if mImg == nil {
			x, err := volimg.LoadImage(ctx, st, mi.OrgID, mi.VolumeID, volimgRef(m))
			if err != nil {
				return nil, err
			}
			mImg = x
		}
		return mImg, nil
	}
	caps, err := (volGuest{}).nativeCaps(ctx, sandboxID)
	if err != nil {
		// Never the scripts of an old agent because a newer one did not say.
		return nil, fmt.Errorf("%w: the guest's agent does not say what it can do: %v", errVolSyncStalled, err)
	}
	g.noReplace, g.batchStage, g.swap, g.move = volStageCaps(caps)
	g.sqlite = slices.Contains(caps, volGuestSQLiteCap)
	// SQLite databases are applied whole, one guarded set each
	// (vol_sync_sqlite.go), never file by file.
	var alone map[string]bool
	if g.sqlite {
		if alone, err = volSQLiteAlone(ctx, gw, mi.OrgID, changes, mountImg, img); err != nil {
			return nil, fmt.Errorf("sync: sqlite: %w", err)
		}
	}
	fams, err := volSQLiteFamilies(ctx, mIdx, hIdx, changes, alone)
	if err != nil {
		return nil, fmt.Errorf("sync: sqlite: %w", err)
	}
	var dels, writes []volimg.Change
	for _, ch := range changes {
		if ch.Path == "" || !volimg.ValidIndexPath(ch.Path) || volimg.IsTransient(ch.Path) || fams.has(ch.Path) {
			continue
		}
		if ch.Del {
			dels = append(dels, ch)
		} else {
			writes = append(writes, ch)
		}
	}
	sort.SliceStable(dels, func(i, j int) bool { return volimg.Depth(dels[i].Path) > volimg.Depth(dels[j].Path) })
	sort.SliceStable(writes, func(i, j int) bool { return volimg.Depth(writes[i].Path) < volimg.Depth(writes[j].Path) })

	// One batched stat for every path the sync may touch.
	var paths []string
	for _, ch := range changes {
		paths = append(paths, ch.Path)
	}
	paths = append(paths, fams.paths()...)
	locals, err := g.statAll(ctx, paths)
	if err != nil {
		return nil, err
	}
	// The files are this sync's from here, but for the change log's batches
	// on a yield.
	defer volFileGate(mountID)()
	logRan := false // a change-log batch went on a yield: locals may be stale
	yield := func() {
		if !sh.pinned && volFileGateYield(mountID) {
			logRan = true
		}
	}
	// touched: the log changed p (or a folder of it, or under it) since this
	// sync read the guest. It stays as the log left it, for the next sync.
	heldBack := map[string]bool{}
	touched := func(p string) bool {
		if !logTouched(p) {
			return false
		}
		if !heldBack[p] {
			heldBack[p] = true
			logHeld++
		}
		return true
	}
	if logTouchedAny() {
		logRan = true
	}
	synced, _ := volSynced.LoadOrStore(mountID, map[string]volSyncedFile{})
	done := synced.(map[string]volSyncedFile)
	sqlSrc := volSQLiteSrc{
		m: func(e *volimg.Entry) (volimg.SQLiteFile, error) {
			x, err := mountImg()
			if err != nil {
				return nil, fmt.Errorf("sync: mount image: %w", err)
			}
			return newVolImageFile(ctx, gw, mi.OrgID, x, e), nil
		},
		h: func(e *volimg.Entry) (volimg.SQLiteFile, error) {
			x, err := img()
			if err != nil {
				return nil, fmt.Errorf("sync: head image: %w", err)
			}
			return newVolImageFile(ctx, gw, mi.OrgID, x, e), nil
		},
		stage: func(ctx context.Context, p string, e *volimg.Entry, mtimeNs int64, body func(io.Writer) error) (string, error) {
			tmp, err := g.stageSQLite(ctx, p, e, mtimeNs, body)
			if err == nil {
				// A sync cut short leaves it to the next one to remove.
				volNoteStaged(mountID, []string{g.abs(tmp)}, true)
			}
			return tmp, err
		},
		drop: g.rmPaths,
		// Recorded before the renames, as the chunks are (vol_sync_chunk.go).
		record: func(ctx context.Context, entries []vold.AdoptEntry) error {
			if err := c.Adopt(ctx, mountID, mi.Generation, entries); err != nil {
				return fmt.Errorf("sync: adopt: %w", err)
			}
			volNoteAdopting(mountID, entries, true)
			return nil
		},
		settled: func(tmps []string) {
			volNoteAdopting(mountID, nil, false)
			abs := make([]string, len(tmps))
			for i, t := range tmps {
				abs[i] = g.abs(t)
			}
			volNoteStaged(mountID, abs, false)
		},
	}
	var adopt []vold.AdoptEntry
	famGone, famRest := fams.split()
	famGone = volFamsUntouched(famGone, touched)
	if a, k, ad, err := g.applySQLite(ctx, famGone, locals, done, sqlSrc); err != nil {
		return nil, err
	} else {
		applied, kept, behind, adopt = applied+a, kept+k, behind+k, append(adopt, ad...)
	}
	// Files are removed and replaced by one guarded batch per sync (see
	// volGuardedOps): each op re-checks the path right before it acts, so a
	// write the guest makes meanwhile is never thrown away.
	// Removals wait for every write of the pass, but those that clear the
	// way for one (see volSyncLateDels).
	dels, lateDels := volSyncLateDels(dels, writes)
	// Held from the removals through their records as head's.
	remove := func(dels []volimg.Change) error {
		if len(dels) > 0 {
			if err := sh.on(); err != nil {
				return err
			}
		}
		var fileDels []volGuardOp
		for _, ch := range dels {
			local := locals[ch.Path]
			if local.exists && local.matches(ch.B) && !local.isDir && local.raw != "" && !touched(ch.Path) {
				fileDels = append(fileDels, volGuardOp{del: true, path: ch.Path, expect: local.guard()})
			} else if local.exists && volOwnCopy(done, ch.Path, local) {
				behind++ // as for a write: an earlier sync's copy, not yet committed
			}
		}
		var record func(context.Context, []vold.AdoptEntry) error
		if mi.Policy.DriveLog {
			record = func(ctx context.Context, gone []vold.AdoptEntry) error {
				return c.Adopt(ctx, mountID, mi.Generation, gone)
			}
		}
		if a, k, ag, err := volSyncRemoveFiles(ctx, dels, fileDels, record, g.guarded); err != nil {
			return err
		} else {
			applied, kept, behind = applied+a, kept+k, behind+ag
		}
		var rest []volimg.Change // folders and links: one at a time
		for _, ch := range dels {
			if local := locals[ch.Path]; local.exists && (local.isDir || local.raw == "") {
				rest = append(rest, ch)
			}
		}
		decide := func(ch volimg.Change) (drop, keep bool) {
			if touched(ch.Path) {
				return false, false
			}
			l := locals[ch.Path]
			if !l.matches(ch.B) {
				return false, true // changed here since the commit: the user's newer work stays
			}
			if volSyncFolderMadeAgain(ch.B, l) {
				// The guest's, not the one head removed. Under the same
				// number, it may also be that folder changed since the commit
				// (a log run emptied it while the sync waited): behind, so
				// the next sync's commit says which.
				if l.ino == ch.B.Ino {
					behind++
				}
				return false, true
			}
			return true, false
		}
		rm := func(ctx context.Context, ch volimg.Change) error {
			err := g.remove(ctx, ch.Path, ch.B.Type == volimg.TypeDir)
			if err != nil {
				// A directory that gained files here keeps them.
				log.Printf("[host-agent] %s: sync %s: keep %s: %v", sandboxID, mountID, ch.Path, err)
			}
			return err
		}
		if a, k, err := volSyncRemoveDirs(ctx, rest, decide, record, rm, yield); err != nil {
			return err
		} else {
			applied, kept = applied+a, kept+k
		}
		sh.off()
		return nil
	}
	yield()
	if err := remove(dels); err != nil {
		return nil, err
	}
	var staged []volStageItem
	var copied []string
	copiedAs := map[string]*volimg.Entry{}
	inWay := volSyncInWay{}
	gone := volGoneDirs(writes, locals)
	for p := range remade {
		delete(gone, p) // the log's removal of an older folder: head's is made
	}
	execs := 0 // guest calls since the last yield
	for _, ch := range writes {
		e := ch.M
		local := locals[ch.Path]
		if execs >= volSyncYieldEvery {
			execs = 0
			yield()
		}
		if touched(ch.Path) {
			continue
		}
		if gone[ch.Path] {
			// Removed here since the commit, and head changed only the
			// directory itself (a merge moves a directory's times): the
			// removal stays for the next commit. Made again, an rm -rf
			// failed with ENOTEMPTY and the tree came back.
			kept++
			continue
		}
		if d, ok := done[ch.Path]; ok && e.Type == volimg.TypeFile && d.vid == e.Vid && local.raw != "" && local.raw == d.raw {
			continue // already head's version, untouched since
		}
		if local.exists && !local.matches(ch.B) {
			// Changed here since the commit (step 4): the guest's version
			// stays for its next commit and the merge.
			if !local.isDir || e.Type != volimg.TypeDir {
				kept++
				inWay[ch.Path] = e.Type == volimg.TypeDir
			}
			if volOwnCopy(done, ch.Path, local) {
				// Not the guest's change: an earlier sync's copy of an older
				// head, which the commit does not hold yet. Its merge
				// would not move head, so nothing else would bring this
				// path there: the mount stays behind and syncs again.
				behind++
			}
			continue
		}
		if e.Type == volimg.TypeFile && (!local.exists || !local.isDir) && (local.raw != "" || !local.exists) {
			// Staged, recorded and swapped in by the chunks below.
			expect := "MISSING"
			if local.exists {
				expect = local.guard()
			} else if ch.B != nil {
				// Removed here since the commit while head changed it: the
				// newer change wins (as the merge would decide). Logged, as
				// it brings back a file the guest removed.
				log.Printf("[host-agent] %s: sync %s: %s was removed here; head changed it since (%s, was %s): writing it back",
					sandboxID, mountID, ch.Path, volimg.VidString(e.Vid), volimg.VidString(ch.B.Vid))
			}
			staged = append(staged, volStageItem{path: ch.Path, e: e, expect: expect})
			continue
		}
		execs++
		if local.exists && local.isDir != (e.Type == volimg.TypeDir) && (local.isDir || local.raw == "") {
			// Rare: held from here to the end of the pass.
			if err := sh.pin(); err != nil {
				return nil, err
			}
			// Head turned a path the guest left alone from a file into a
			// directory or back: clear it first (a file with the others,
			// below). A directory that still holds the guest's own files is
			// left as it is.
			if err := g.remove(ctx, ch.Path, local.isDir); err != nil {
				log.Printf("[host-agent] %s: sync %s: keep %s: %v", sandboxID, mountID, ch.Path, err)
				kept++
				inWay[ch.Path] = true
				continue
			}
		}
		switch e.Type {
		case volimg.TypeDir:
			if local.exists && local.isDir {
				// There when the sync looked: only its mode and owner can
				// change. A mkdir would make it again if the guest removed it
				// since (an rm -rf or a rename running under the sync).
				if err := g.dirMeta(ctx, ch.Path, e); err != nil {
					return nil, err
				}
				if a, ok := volSyncedFolder(ch.Path, e, local); ok {
					adopt = append(adopt, a)
				}
				break
			}
			copied = append(copied, ch.Path) // made below, then adopted with the links
			copiedAs[ch.Path] = e
			continue
		case volimg.TypeSymlink:
			copied = append(copied, ch.Path)
			copiedAs[ch.Path] = e
			continue
		case volimg.TypeFile:
			// Written in place and recorded after it is made: held from
			// here to the end of the pass.
			if err := sh.pin(); err != nil {
				return nil, err
			}
			x, err := img()
			if err != nil {
				return nil, fmt.Errorf("sync: head image: %w", err)
			}
			if volSyncSkips(gw.ContentRefusal(ctx, mi.OrgID, x, e), sandboxID, ch.Path) {
				continue
			}
			read := func(e *volimg.Entry, w io.Writer) error {
				volFromHead(ctx, c, mi, x, e)
				return gw.Read(ctx, mi.OrgID, x, e, 0, int64(e.Size), w)
			}
			if local.isDir { // it was: a file a program has made there since stays
				n, err := g.applyChunk(ctx, c, mi, []volStageItem{{path: ch.Path, e: e, expect: "MISSING"}}, read, done)
				if err != nil {
					return nil, err
				}
				applied, kept, behind = applied+n.applied, kept+n.kept, behind+n.again
				continue
			}
			a, err := g.writeFile(ctx, ch.Path, e, func(w io.Writer) error { return read(e, w) })
			if err != nil {
				return nil, err
			}
			adopt = append(adopt, a)
		default:
			continue // devices, fifos and sockets are not synced
		}
		applied++
	}
	// Links and directories are adopted like files: unadopted, a copy read
	// as this mount's own change, so a link another mount had since
	// repointed lost to the stale copy, and a directory another mount had
	// since removed came back. A directory is matched by its inode only:
	// the files the sync goes on to write into it move its times.
	//
	// They are recorded before they are made: a host agent killed between a
	// mkdir and its record left a copy that read as this mount's own new
	// directory, and the next commit brought back what another mount (or
	// this guest, since) had removed. A record made ahead matches by type
	// (and a link's target) until the inode replaces it.
	// Held from the records made ahead through the records by inode.
	yield()
	copied = slices.DeleteFunc(copied, touched)
	if len(copied) > 0 || len(adopt) > 0 {
		if err := sh.on(); err != nil {
			return nil, err
		}
	}
	// The files and links they replace go first.
	var files []string
	for _, p := range copied {
		l := locals[p]
		if l.exists && !l.isDir && l.raw != "" && !(l.isLink && copiedAs[p].Type == volimg.TypeSymlink) {
			files = append(files, p)
		}
	}
	if k, a, err := g.makeWay(ctx, files, locals, inWay); err != nil {
		return nil, err
	} else {
		kept, behind = kept+k, behind+a
	}
	copied = slices.DeleteFunc(copied, inWay.has)
	var links []vold.AdoptEntry
	var notMade error
	if len(copied) > 0 {
		pending := make([]vold.AdoptEntry, 0, len(copied))
		for _, p := range copied {
			e := copiedAs[p]
			pe := vold.AdoptEntry{Path: p, Vid: volimg.VidString(e.Vid), Pending: true, Dir: e.Type == volimg.TypeDir}
			if e.Type == volimg.TypeSymlink {
				pe.Target = e.Target
			}
			pending = append(pending, pe)
		}
		if err := c.Adopt(ctx, mountID, mi.Generation, pending); err != nil {
			return nil, fmt.Errorf("sync: adopt: %w", err)
		}
		failed := map[string]error{}
		for _, p := range copied {
			if e := copiedAs[p]; e.Type == volimg.TypeDir {
				failed[p] = g.mkdir(ctx, p, e)
			} else {
				failed[p] = g.symlink(ctx, p, e.Target, locals[p])
			}
		}
		ls, err := g.statAll(ctx, copied)
		if err != nil {
			return nil, err
		}
		for i, p := range copied {
			l, e := ls[p], copiedAs[p]
			// For what is not made. The record made ahead would take whatever
			// a program makes there later for head's: this one matches nothing.
			rec := vold.AdoptEntry{Path: p, Size: -1}
			switch {
			case inWay.has(p): // nor can it be, below what stays
			case l.exists && l.raw == "" && l.isDir == (e.Type == volimg.TypeDir):
				rec = pending[i] // the stat does not say more
				applied++
			case e.Type == volimg.TypeDir && l.isDir:
				rec = vold.AdoptEntry{Path: p, Vid: volimg.VidString(e.Vid), Ino: l.ino, Dir: true}
				applied++
			case e.Type == volimg.TypeSymlink && l.isLink && l.target == e.Target:
				rec = vold.AdoptEntry{Path: p, Vid: volimg.VidString(e.Vid), Size: l.size, MtimeMs: l.mtimeMs, Ino: l.ino}
				links = append(links, rec) // made and seen in place above
				applied++
			case l.exists: // a program has made its own there since: it stays
				inWay[p] = e.Type == volimg.TypeDir
				kept++
			}
			if !inWay.has(p) {
				notMade = errors.Join(notMade, failed[p])
			}
			adopt = append(adopt, rec)
		}
	}
	staged = slices.DeleteFunc(staged, func(it volStageItem) bool { return inWay.has(it.path) })
	// Staged files, a chunk at a time, each recorded as head's copies before
	// its renames: whatever cuts the sync short after that (the budget, a
	// stop freezing the guest mid-batch) leaves every copy the guest got
	// adopted. Copies written above are recorded first.
	if len(adopt) > 0 {
		if err := c.Adopt(ctx, mountID, mi.Generation, adopt); err != nil {
			return nil, fmt.Errorf("sync: adopt: %w", err)
		}
		adopt = nil
		volPlaced(ctx, c, mountID, mi.Generation, links)
	}
	if notMade != nil {
		return nil, notMade
	}
	sh.off()
	volSyncStageOrder(staged)
	for i := 0; i < len(staged); {
		if i > 0 && (time.Since(start) > volSyncBudget || volMountOpWanted(mountID)) {
			partial = true
			break
		}
		if i > 0 {
			// A change-log batch waiting goes between two chunks: a fresh
			// edit must not wait out a whole tree landing.
			if volFileGateYield(mountID) {
				logRan = true
			}
		}
		j := i + 1
		for size := staged[i].e.Size; j < len(staged) && j-i < volSyncChunkFiles && size+staged[j].e.Size <= volSyncChunkBytes; j++ {
			size += staged[j].e.Size
		}
		x, err := img()
		if err != nil {
			return nil, fmt.Errorf("sync: head image: %w", err)
		}
		chunk := slices.DeleteFunc(slices.Clone(staged[i:j]), func(it volStageItem) bool { return touched(it.path) })
		if logRan {
			ps := make([]string, len(chunk))
			for k, it := range chunk {
				ps[k] = it.path
			}
			now, err := g.statAll(ctx, ps)
			if err != nil {
				return nil, err
			}
			var stale int
			chunk, stale = volFreshItems(chunk, now)
			kept += stale
		}
		i = j
		chunk = slices.DeleteFunc(chunk, func(it volStageItem) bool {
			return volSyncSkips(gw.ContentRefusal(ctx, mi.OrgID, x, it.e), sandboxID, it.path)
		})
		if len(chunk) == 0 {
			continue
		}
		n, err := g.applyChunk(ctx, c, mi, chunk, func(e *volimg.Entry, w io.Writer) error {
			volFromHead(ctx, c, mi, x, e)
			return gw.Read(ctx, mi.OrgID, x, e, 0, int64(e.Size), w)
		}, done)
		applied, kept, behind = applied+n.applied, kept+n.kept, behind+n.again
		if err != nil {
			return nil, err
		}
	}
	// The removals, once every write is in: a pass cut short leaves them to
	// the next one (the mount still holds them, so its diff still has them).
	if !partial && len(lateDels) > 0 {
		yield()
		if err := remove(lateDels); err != nil {
			return nil, err
		}
	}
	yield()
	famRest = volFamsUntouched(famRest, func(p string) bool { return touched(p) || inWay.has(p) })
	if famRest, err = volSyncFamsReadable(ctx, gw, mi.OrgID, img, famRest, sandboxID); err != nil {
		return nil, err
	}
	if a, k, ad, err := g.applySQLite(ctx, famRest, locals, done, sqlSrc); err != nil {
		return nil, err
	} else {
		applied, kept, behind, adopt = applied+a, kept+k, behind+k, append(adopt, ad...)
	}
	steps.mark("apply")

	// 5. The copies are head's versions, not this writer's changes.
	if len(adopt) > 0 {
		if err := c.Adopt(ctx, mountID, mi.Generation, adopt); err != nil {
			return nil, fmt.Errorf("sync: adopt: %w", err)
		}
	}
	if partial {
		// Not at head yet: the control plane sends another sync, which goes
		// on from what this one applied.
		delete(out, "mountedCommitId")
		out["partial"], out["applied"], out["conflicts"] = true, applied, conflicts
		return out, nil
	}
	if logHeld > 0 {
		// Not at head: the paths the log is ahead on wait for head to catch
		// up (the merge of the writer's commit moves it), or volLogHoldFor.
		behind += logHeld
	}
	if behind > 0 {
		// A database still at the guest's version (held open, or changed
		// since the commit) is not at head, and nothing else would bring it
		// there: the guest's next commit of it can merge as a no-op (a
		// reader's empty -wal adds nothing), so head need not move again.
		// The mount stays reported behind and this host syncs it again
		// (volSyncFollowUp); the minute reconcile backs that up.
		delete(out, "mountedCommitId")
		out["behind"], out["applied"], out["conflicts"] = behind, applied, conflicts
		volSyncApplied(out, h.CommitID, hr.Behind)
		return out, nil
	}
	volReport(sandboxID, mountID, vold.MountReport{State: "mounted", Generation: mi.Generation, MountedCommitID: h.CommitID,
		BaseCommitID: mi.BaseCommitID, DeviceID: mi.Device.CHID, Serial: mi.Device.Serial})
	out["applied"], out["conflicts"] = applied, conflicts
	volSyncApplied(out, h.CommitID, hr.Behind)
	return out, nil
}

// volSyncView brings a read-only view up to head. The guest shows the mount
// through a read-only bind of a writable private mount (the view path); head's
// changes are written there the way a drive-mode sync writes a read/write
// mount, except that nothing is committed and nothing the guest holds is
// weighed against them: nobody writes to a read-only mount, so head's version
// always wins.
//
//   - A changed file is staged beside its path and renamed over it: it is
//     never missing, an open copy keeps reading the version it opened, and a
//     process with its cwd inside sees the new one. Nothing waits for holders.
//   - What the view shows is vold's MountedCommit for the generation; the
//     diff runs from there, and it moves only once every change is in, so a
//     sync that fails part way is redone whole by the next one.
func volSyncView(ctx context.Context, sandboxID string, mi vold.MountInfo, steps *volSteps, applied *int) (map[string]any, error) {
	mountID := mi.MountID
	if !mi.View || mi.Device.ReadOnly {
		return volPullView(ctx, sandboxID, mountID)
	}
	g := volGuest{}
	// Idempotent: this is the guest saying where the view is, or that the
	// disk is mounted in place (its agent predates views).
	_, view, err := g.MountView(ctx, sandboxID, volGuestMountReq(mi.MountPath, true, true, mi.Device))
	if err != nil {
		return nil, fmt.Errorf("sync: %w", err)
	}
	if view == "" {
		// The guest mounted the disk in place: its agent has no read-only
		// views (no vol1.roview), or setting one up failed in the guest.
		// Every catch-up is then a disk swap, which waits on open files.
		if _, seen := volViewInPlaceLogged.LoadOrStore(mountID, mi.Generation); !seen {
			log.Printf("[host-agent] %s: sync %s: the guest shows this read-only mount in place, not as a view; catching up by swapping its disk", sandboxID, mountID)
		}
		return volPullView(ctx, sandboxID, mountID)
	}
	c := volClient()
	gw := volGW.Load()
	if c == nil || gw == nil {
		return nil, errVolUnavailable
	}
	// Temp files of a catch-up a killed host agent was staging are on no
	// record: the search finds them. Only one catch-up of a view runs at a
	// time (volCmdSync), and a change-log batch stages only under the file
	// gate, so none of this process's is in flight.
	func() {
		defer volFileGate(mountID)()
		volSweepTempsDue(ctx, volGuestFS{sandboxID: sandboxID, root: view}, mountID, mi.Generation)
	}()
	st := gw.BlockStore()
	// The unfinished catch-ups to retrace (mountState.Toward). Too many, or
	// one whose commit is gone (retention dropped it), and the view gets
	// head's disk instead, unless something holds it open: then the rest
	// are retraced, which is the best this view can do until it lets go.
	towardIdx := map[string]*volimg.Index{}
	swap := len(mi.Toward) >= volViewMaxToward
	for _, t := range mi.Toward {
		if swap {
			break
		}
		x, err := volimg.LoadIndex(ctx, st, mi.OrgID, mi.VolumeID, volimgRef(t))
		if errors.Is(err, volimg.ErrNotFound) {
			swap = true
			break
		} else if err != nil {
			return nil, fmt.Errorf("sync: unfinished catch-up's index: %w", err)
		}
		towardIdx[t.CommitID] = x
	}
	if swap {
		log.Printf("[host-agent] %s: sync %s: %d unfinished catch-ups; swapping the view's disk", sandboxID, mountID, len(mi.Toward))
		out, err := volPullView(ctx, sandboxID, mountID)
		var ce *vold.CodedError
		if !errors.As(err, &ce) || ce.Code != "volume_busy" {
			return out, err
		}
		log.Printf("[host-agent] %s: sync %s: the view is held open (%v); retracing what can be", sandboxID, mountID, err)
		for _, t := range mi.Toward {
			if towardIdx[t.CommitID] != nil {
				continue
			}
			if x, err := volimg.LoadIndex(ctx, st, mi.OrgID, mi.VolumeID, volimgRef(t)); err == nil {
				towardIdx[t.CommitID] = x
			}
		}
	}
	// One device change at a time: an explicit pull swaps this disk.
	lk, _ := volPullLocks.LoadOrStore(sandboxID, &sync.Mutex{})
	lk.(*sync.Mutex).Lock()
	defer lk.(*sync.Mutex).Unlock()
	if cur, err := c.Mount(ctx, mountID, 0); err != nil {
		return nil, err
	} else if cur.Generation != mi.Generation || cur.Closed {
		return nil, &vold.CodedError{Code: "commit_failed", Msg: "sync: the mount changed device meanwhile; retrying", Retryable: true}
	} else {
		mi = cur
	}
	shown := mi.Mounted
	if shown.ImageSha == "" {
		shown = mi.BaseRef
	}
	// A view with no catch-up part way names what it shows (volSync's M):
	// its head read is never held while the folder's image is derived.
	from := ""
	if len(mi.Toward) == 0 {
		from = shown.CommitID
	}
	hr, err := (volCP{}).AwaitHeadFrom(ctx, mountID, from, 0)
	if err == nil && hr.Deriving {
		err = errVolHeadDerivingQueued
	} else if err == nil && hr.Head.ImageSha == "" {
		err = errors.New("no head image")
	}
	if err != nil {
		return nil, fmt.Errorf("sync: head: %w", err)
	}
	h := hr.Head
	steps.mark("head")
	report := func() {
		volReport(sandboxID, mountID, vold.MountReport{State: "mounted", Generation: mi.Generation, MountedCommitID: shown.CommitID,
			BaseCommitID: mi.BaseCommitID, DeviceID: mi.Device.CHID, Serial: mi.Device.Serial})
	}
	out := map[string]any{"mountedCommitId": shown.CommitID, "applied": 0, "conflicts": 0}
	// The view's change-log state (vol_logapply_view.go): what the log
	// applied here and has not seen head reach yet.
	vl := volViewLogOf(mi)
	if vl == nil {
		return nil, &vold.CodedError{Code: "commit_failed", Msg: "sync: the mount changed device meanwhile; retrying", Retryable: true}
	}
	volViewLogSetPath(vl, view)
	atHead := len(mi.Toward) == 0 && (h.CommitID == shown.CommitID || h.IndexSha == shown.IndexSha)
	if atHead && !volViewLogOwes(mountID) {
		report() // clears an error an earlier attempt left
		volViewEnsureWAL(ctx, sandboxID, mi, view, shown)
		volSyncApplied(out, h.CommitID, hr.Behind)
		return out, nil
	}

	hIdx, err := volimg.LoadIndex(ctx, st, mi.OrgID, mi.VolumeID, volimgRef(h))
	if err != nil {
		return nil, fmt.Errorf("sync: head index: %w", err)
	}
	var changes []volimg.Change
	sIdx := hIdx
	if !atHead {
		if sIdx, err = volimg.LoadIndex(ctx, st, mi.OrgID, mi.VolumeID, volimgRef(shown)); err != nil {
			return nil, fmt.Errorf("sync: view index: %w", err)
		}
		var toward []*volimg.Index
		for _, t := range mi.Toward {
			if x := towardIdx[t.CommitID]; x != nil && t.CommitID != h.CommitID && t.CommitID != shown.CommitID {
				toward = append(toward, x) // (head's and the shown commit's paths are in the diff already)
			}
		}
		if changes, err = volViewChanges(ctx, sIdx, hIdx, toward); err != nil {
			return nil, fmt.Errorf("sync: diff: %w", err)
		}
	}
	steps.mark("diff")
	gfs := volGuestFS{sandboxID: sandboxID, root: view, noReplace: volGuestNoReplace(ctx, sandboxID)}
	// From here to the view's commit the catch-up holds the file gate: a
	// change-log batch (vol_logapply_view.go) never writes between what it
	// decides and what it writes. Head's older version never goes over one
	// the log brought further, nor brings back a file the log removed
	// (volLogHoldBack); the paths it holds back, and every other one the log
	// recorded, are brought to head once head has them (volViewOwed).
	defer volFileGate(mountID)()
	now := volLogHoldClock(time.Now(), hr.Behind)
	owed, settled, waiting, err := volViewOwed(ctx, mountID, hIdx, changes, now)
	if err != nil {
		return nil, fmt.Errorf("sync: log records: %w", err)
	}
	changes, held := volLogHoldBack(mountID, append(changes, owed...), now)
	changes = volViewAtHead(ctx, gfs, vl.done, changes)
	behind := held + waiting
	if behind > 0 {
		out["behind"] = behind
	}
	if atHead && len(changes) == 0 {
		volViewLogSettle(mountID, mi.Generation, settled)
		report()
		volViewEnsureWAL(ctx, sandboxID, mi, view, shown)
		volSyncApplied(out, h.CommitID, hr.Behind)
		return out, nil
	}
	// From the first write on the view is part way to head until the last
	// lands: said first, so a catch-up that stops anywhere (an error, the
	// host-agent going away) leaves the next one what to retrace. (A view
	// at head writing only what the log recorded keeps the records until it
	// lands: they are what the next one retraces.)
	if !atHead {
		if err := c.AddToward(ctx, mountID, mi.Generation, h); err != nil {
			return nil, fmt.Errorf("sync: record the catch-up: %w", err)
		}
	}

	// Directories shallowest first, with the deletes that clear the way for
	// a write (batch 1); files are staged into the directories that now
	// exist, then renamed into place oldest first with the symlinks and the
	// SQLite databases (batch 2); then the other deletes, deepest first
	// (batch 3; see volSyncLateDels).
	// A database and its sidecars are one "sqlite" op (volViewSQLite),
	// never a file each: a database beside the other version's -wal or
	// -journal is a corrupt one. A database head removes goes before the
	// deletes, so a removed directory never takes its files in any order.
	fams, err := volSQLiteFamilies(ctx, sIdx, hIdx, changes, nil)
	if err != nil {
		return nil, fmt.Errorf("sync: sqlite: %w", err)
	}
	var dels, writes []volimg.Change
	for _, ch := range changes {
		if ch.Path == "" || !volimg.ValidIndexPath(ch.Path) || volimg.IsTransient(ch.Path) || volimg.IsSQLiteShm(ch.Path) || fams.has(ch.Path) {
			continue
		}
		if ch.Del {
			dels = append(dels, ch)
		} else {
			writes = append(writes, ch)
		}
	}
	sort.SliceStable(dels, func(i, j int) bool { return volimg.Depth(dels[i].Path) > volimg.Depth(dels[j].Path) })
	sort.SliceStable(writes, func(i, j int) bool { return volimg.Depth(writes[i].Path) < volimg.Depth(writes[j].Path) })
	var first, second, third []volApplyOp
	var files []*volimg.Entry
	var x, sx *volimg.ImageMap
	headImg := func() (*volimg.ImageMap, error) {
		if x == nil {
			m, err := volimg.LoadImage(ctx, st, mi.OrgID, mi.VolumeID, volimgRef(h))
			if err != nil {
				return nil, fmt.Errorf("sync: head image: %w", err)
			}
			x = m
		}
		return x, nil
	}
	var staged []string
	dropStaged := func() {
		if len(staged) == 0 {
			return
		}
		ops := make([]volApplyOp, len(staged))
		for i, p := range staged {
			ops[i] = volApplyOp{Op: "rm", Path: p}
		}
		rctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, _ = g.Apply(rctx, sandboxID, view, ops)
	}
	n := 0
	stage := func(p string, e *volimg.Entry, size int64, body func(io.Writer) error) (string, error) {
		n++
		tmp := volimg.Join(volimg.ParentOf(p), fmt.Sprintf(".pt-repl.view%x-%d.tmp", time.Now().UnixNano(), n))
		timeout := 30*time.Second + time.Duration(size/(8<<20))*time.Second
		r, err := gfs.call(ctx, volGuestFileReq{Op: gfs.stageOp(), Path: gfs.abs(tmp), Size: size, Mode: volGuestMode(e.Mode)}, body, timeout)
		if err == nil && !r.OK {
			err = fmt.Errorf("guest write %s: %s", p, r.Error)
		}
		if err != nil {
			return "", err
		}
		staged = append(staged, tmp)
		return tmp, nil
	}
	sqlSrc := volSQLiteSrc{
		m: func(e *volimg.Entry) (volimg.SQLiteFile, error) {
			if sx == nil {
				m, err := volimg.LoadImage(ctx, st, mi.OrgID, mi.VolumeID, volimgRef(shown))
				if err != nil {
					return nil, fmt.Errorf("sync: view image: %w", err)
				}
				sx = m
			}
			return newVolImageFile(ctx, gw, mi.OrgID, sx, e), nil
		},
		h: func(e *volimg.Entry) (volimg.SQLiteFile, error) {
			m, err := headImg()
			if err != nil {
				return nil, err
			}
			return newVolImageFile(ctx, gw, mi.OrgID, m, e), nil
		},
	}
	famGone, famRest := fams.split()
	for _, f := range famGone {
		first = append(first, volApplyOp{Op: "sqlite", Path: f.key})
	}
	clearing, lateDels := volSyncLateDels(dels, writes)
	for _, ch := range clearing {
		first = append(first, volApplyOp{Op: "rm", Path: ch.Path})
	}
	for _, ch := range lateDels {
		third = append(third, volApplyOp{Op: "rm", Path: ch.Path})
	}
	for _, ch := range writes {
		e := ch.M
		switch e.Type {
		case volimg.TypeDir:
			first = append(first, volApplyOp{Op: "mkdir", Path: ch.Path, Mode: volGuestMode(e.Mode), UID: int(e.UID), GID: int(e.GID)})
		case volimg.TypeSymlink:
			second = append(second, volApplyOp{Op: "symlink", Path: ch.Path, Target: e.Target, UID: int(e.UID), GID: int(e.GID)})
		case volimg.TypeFile:
			files = append(files, e)
		default:
			continue // devices, fifos and sockets are not synced
		}
		*applied++
	}
	*applied += len(dels) + len(fams)
	failed := 0
	apply := func(ops []volApplyOp) error {
		const chunk = 512
		for i := 0; i < len(ops); i += chunk {
			part := ops[i:min(i+chunk, len(ops))]
			res, err := g.Apply(ctx, sandboxID, view, part)
			if err != nil {
				return err
			}
			for j, r := range res {
				if r != "" {
					failed++
					log.Printf("[host-agent] %s: sync %s: %s %s: %s", sandboxID, mountID, part[j].Op, part[j].Path, r)
				}
			}
		}
		return nil
	}
	if err := apply(first); err != nil {
		return nil, fmt.Errorf("sync: %w", err)
	}
	// Staging writes only temp files, so a change-log batch waiting for the
	// gate goes in between (a 20k-file catch-up held it for most of a
	// minute). A file a batch wrote or removed meanwhile is the batch's: its
	// rename below is dropped, and its record brings it to head once head
	// has it (volViewOwed). A batch reports every path it looks at, also
	// the ones it then leaves alone (an entry over a version it cannot
	// place, which this catch-up's own volViewAtHead made unknown to it):
	// only a record made since tracking began says the batch changed the
	// path. A rename dropped without one left the old version under a
	// commit that names head's, with nothing owed: stale for good.
	logTouched, untrack := volLogTrackExact(mountID)
	defer untrack()
	logWrote := volViewLogWroteSince(mountID, logTouched, time.Now())
	slices.SortStableFunc(files, func(a, b *volimg.Entry) int { return cmp.Compare(a.MtimeNs, b.MtimeNs) })
	for i, e := range files {
		if i > 0 && i%volViewYieldEvery == 0 {
			volFileGateYield(mountID)
		}
		m, err := headImg()
		if err == nil && volSyncSkips(gw.ContentRefusal(ctx, mi.OrgID, m, e), sandboxID, e.Path) {
			continue
		}
		if err == nil {
			var tmp string
			tmp, err = stage(e.Path, e, int64(e.Size), func(w io.Writer) error { return gw.Read(ctx, mi.OrgID, m, e, 0, int64(e.Size), w) })
			if err == nil {
				second = append(second, volApplyOp{Op: "rename", Path: e.Path, From: tmp, Mode: volGuestMode(e.Mode), UID: int(e.UID), GID: int(e.GID), MtimeNs: e.MtimeNs})
			}
		}
		if err != nil {
			dropStaged()
			return nil, fmt.Errorf("sync: %w", err)
		}
	}
	if famRest, err = volSyncFamsReadable(ctx, gw, mi.OrgID, headImg, famRest, sandboxID); err != nil {
		dropStaged()
		return nil, fmt.Errorf("sync: %w", err)
	}
	for _, f := range famRest {
		op, err := volViewSQLite(f, sqlSrc, stage)
		if err != nil {
			dropStaged()
			return nil, fmt.Errorf("sync: %w", err)
		}
		second = append(second, op)
	}
	steps.mark("stage")
	kept := second[:0]
	var dropped []volApplyOp
	logOwns := map[string]bool{}
	lookedAt := 0
	for _, op := range second {
		if op.Op == "rename" && logWrote(op.Path) {
			dropped = append(dropped, volApplyOp{Op: "rm", Path: op.From})
			logOwns[op.Path] = true
			*applied--
			continue
		}
		if op.Op == "rename" && logTouched(op.Path) {
			lookedAt++
		}
		kept = append(kept, op)
	}
	second = kept
	if lookedAt > 0 {
		log.Printf("[host-agent] %s: sync %s: %d files a change-log batch looked at but left alone get head's version", sandboxID, mountID, lookedAt)
	}
	if len(dropped) > 0 {
		_ = apply(dropped) // only temp files; a leftover is swept
	}
	if err := apply(second); err != nil {
		dropStaged()
		return nil, fmt.Errorf("sync: %w", err)
	}
	if err := apply(third); err != nil {
		return nil, fmt.Errorf("sync: %w", err)
	}
	steps.mark("apply")
	if failed > 0 {
		// The view stays at what it showed, part way to head (Toward): the
		// next sync diffs from there and writes every change again, and
		// every path this one may have changed.
		return nil, fmt.Errorf("sync: %d of %d changes could not be applied to the read-only view", failed, len(first)+len(second)+len(third))
	}
	if err := c.SetMounted(ctx, mountID, mi.Generation, h); err != nil {
		return nil, fmt.Errorf("sync: record the view's commit: %w", err)
	}
	shown = h
	volViewLogSettle(mountID, mi.Generation, settled)
	written := files[:0:0]
	for _, e := range files {
		if !logOwns[e.Path] {
			written = append(written, e)
		}
	}
	volViewNoteWritten(ctx, gfs, vl.done, written)
	report()
	volViewEnsureWAL(ctx, sandboxID, mi, view, shown)
	out["mountedCommitId"], out["applied"] = h.CommitID, *applied
	volSyncApplied(out, h.CommitID, hr.Behind)
	return out, nil
}

// volViewInPlaceLogged: mounts whose guest answered a view request with an
// in-place mount, logged once per mount.
var volViewInPlaceLogged sync.Map // mountID -> generation

// volViewMaxToward bounds the unfinished catch-ups a view retraces; past it
// the view's disk is swapped for head's.
const volViewMaxToward = 8

// volViewChanges is what a view's catch-up writes: every change from the
// commit it shows to head, and every path an unfinished catch-up (toward)
// changed, which may hold that commit's version now. Those are brought to
// head's version too (removed where head has none), even where head and
// the shown commit agree: that is how a catch-up that stopped part way is
// undone.
func volViewChanges(ctx context.Context, shown, head *volimg.Index, toward []*volimg.Index) ([]volimg.Change, error) {
	changes, err := volimg.Diff(ctx, shown, head)
	if err != nil {
		return nil, err
	}
	seen := make(map[string]bool, len(changes))
	for _, ch := range changes {
		seen[ch.Path] = true
	}
	for _, t := range toward {
		tc, err := volimg.Diff(ctx, shown, t)
		if err != nil {
			return nil, err
		}
		for _, ch := range tc {
			if seen[ch.Path] {
				continue
			}
			seen[ch.Path] = true
			he, inHead, err := head.Lookup(ctx, ch.Path)
			if err != nil {
				return nil, err
			}
			was := ch.M // what the path may hold now
			if was == nil {
				was = ch.B
			}
			if inHead {
				changes = append(changes, volimg.Change{Path: ch.Path, B: was, M: he})
			} else {
				changes = append(changes, volimg.Change{Path: ch.Path, Del: true, B: was})
			}
		}
	}
	return changes, nil
}

// volViewSQLite is the "sqlite" op (the in-VM agent's volApplySQLite) that
// brings a database in a view to head's version. Head's version goes in as
// its committed content, one database file with the rollback journal's
// header (volimg.SQLiteImage): a reader that cannot create the -wal and
// -shm on a read-only mount opens no WAL-mode database. The shown version's
// committed content goes with it when its sidecars add to its database, for
// a view that still has them; files that do not read as SQLite go as they
// are.
func volViewSQLite(f *volSQLiteFam, src volSQLiteSrc, stage func(p string, e *volimg.Entry, size int64, body func(io.Writer) error) (string, error)) (volApplyOp, error) {
	mem := volimg.SQLiteMembers(f.key)
	h0 := f.h[0]
	if h0 == nil {
		// Sidecars head has without their database: nothing SQLite opens.
		return volApplyOp{Op: "sqlite", Path: f.key}, nil
	}
	op := volApplyOp{Op: "sqlite", Path: f.key, Mode: volGuestMode(h0.Mode), UID: int(h0.UID), GID: int(h0.GID)}
	for _, e := range f.h {
		if e != nil {
			op.MtimeNs = max(op.MtimeNs, e.MtimeNs)
		}
	}
	op.Sides = []int64{-1, -1}
	for i := 1; i < 3; i++ {
		if f.m[i] != nil {
			op.Sides[i-1] = int64(f.m[i].Size)
		}
	}
	hImg, err := volSQLiteImage(src.h, f.h)
	if errors.Is(err, volimg.ErrNotSQLite) {
		op.Exact = true
		for i, dst := range []*string{&op.From, &op.Wal, &op.Journal} {
			e := f.h[i]
			if e == nil {
				continue
			}
			r, err := src.h(e)
			if err != nil {
				return op, err
			}
			tmp, err := stage(mem[i], e, int64(e.Size), func(w io.Writer) error {
				_, err := io.Copy(w, io.NewSectionReader(r, 0, r.Size()))
				return err
			})
			if err != nil {
				return op, err
			}
			*dst = tmp
		}
		return op, nil
	} else if err != nil {
		return op, err
	}
	if f.m[0] != nil && (f.m[1] != nil || f.m[2] != nil) {
		if oImg, err := volSQLiteImage(src.m, f.m); err == nil {
			if oImg.Alone {
				op.Plain = true
			} else if op.Old, err = stage(f.key, f.m[0], oImg.Size, func(w io.Writer) error { return oImg.Write(w, true) }); err != nil {
				return op, err
			}
		} else if !errors.Is(err, volimg.ErrNotSQLite) {
			return op, err
		}
	}
	op.From, err = stage(f.key, h0, hImg.Size, func(w io.Writer) error { return hImg.Write(w, true) })
	return op, err
}

// volPullView is the catch-up of a read-only mount that is not a view (an
// older agent mounted it in place, or its device predates views): a disk
// swap, which waits for its open files. The new generation is opened as a
// view, so the swap happens once.
func volPullView(ctx context.Context, sandboxID, mountID string) (map[string]any, error) {
	out, err := volPullOpts(ctx, sandboxID, mountID, nil, true)
	var ce *vold.CodedError
	if errors.As(err, &ce) && ce.Code == "volume_busy" {
		// Said on the mount (its error) until a catch-up lands: without it
		// the mount reads as mounted and current while it stays behind.
		return nil, &vold.CodedError{Code: ce.Code, Holders: ce.Holders,
			Msg: "this read-only mount is behind the volume's head until these let go of it: " + volHoldersText(ce.Holders)}
	}
	return out, err
}

// volHoldersText names the first few holders of a mount for a person.
func volHoldersText(hs []vold.Holder) string {
	var parts []string
	for i, h := range hs {
		if i == 5 {
			parts = append(parts, fmt.Sprintf("and %d more", len(hs)-5))
			break
		}
		if h.Pid > 0 {
			parts = append(parts, fmt.Sprintf("%s (pid %d, %s %s)", h.Comm, h.Pid, h.Kind, h.Path))
		} else {
			parts = append(parts, fmt.Sprintf("%s %s", h.Kind, h.Path))
		}
	}
	if len(parts) == 0 {
		return "open files"
	}
	return strings.Join(parts, ", ")
}

// volGuestFS drives the in-VM agent's file verbs under one mount path.
type volGuestFS struct {
	sandboxID string
	root      string
	// noReplace: the guest's agent predates replace_file (a guest served
	// through exec, vol_legacy.go), so a write lands through write_file on a
	// temp name and a rename.
	noReplace bool
	// stepHold (a change-log apply): commits are held only from a chunk's
	// record to its renames, not while it stages. nil: the caller holds them.
	stepHold func(ctx context.Context) (release func(), err error)
	// logApplied (a change-log apply): the copies it adopts are also kept as
	// the mount's log-applied records (vold.AdoptEntry.LogAt).
	logApplied bool
	// batchStage: the guest agent has stage_files (vol1.stage), so a chunk
	// of small files stages in one call (vol_logapply.go).
	batchStage bool
	// swap: the guest agent has swap_files (vol_swap.go). mountID: whose
	// files in use it counts, and whose tree it has searched after a failure.
	// held: the hold of the commits it runs under. move: a swap can be a move.
	// leaveOpen: it moves no file that is open, however long that takes.
	swap      bool
	move      bool
	leaveOpen bool
	mountID   string
	held      *volHeld
	// sqlite: it has swap_sqlite (vol_sync_sqlite.go).
	sqlite bool
	// record (a change-log apply to a read-only view, vol_logapply_view.go):
	// a chunk's copies are recorded through it before their renames instead
	// of adopted with vold. A view never commits, so it has nothing to adopt.
	record func(entries []vold.AdoptEntry) error
}

type volLocal struct {
	exists, isDir bool
	size, mtimeMs int64
	// From the batched stat: the inode and the mtime in nanoseconds (0: not
	// known, the per-file stat only gives milliseconds).
	ino     uint64
	mtimeNs int64
	// raw is the batched stat line (size, inode, type, mtime): what a
	// sync or the log records a copy it placed by ("" when only the
	// per-file stat answered).
	raw string
	// ctimeNs and cline: the inode's ctime (0: not known) and the batched
	// stat line with it (volLocal.guard), from the batched stat only.
	ctimeNs int64
	cline   string
	// A symlink (batched stat only) and where it points.
	isLink bool
	target string
}

// matches reports whether the guest still holds exactly what the index
// entry describes (nil: the path did not exist). With the inode and the
// nanosecond mtime it cannot mistake an edit for the committed file: a write
// in place moves the mtime, and a replace makes a new inode.
func (l volLocal) matches(e *volimg.Entry) bool {
	if e == nil {
		return !l.exists
	}
	if !l.exists || l.isDir != (e.Type == volimg.TypeDir) {
		return false
	}
	if l.isLink || (l.raw != "" && e.Type == volimg.TypeSymlink) {
		// A link is its target. The inode and mtime of a link the sync
		// wrote are this guest's own, never head's: compared, every copied
		// link read as the user's newer work and went aside as a conflict.
		return l.isLink && e.Type == volimg.TypeSymlink && l.target == e.Target
	}
	if l.isDir {
		return true
	}
	if l.size != int64(e.Size) {
		return false
	}
	if l.mtimeNs != 0 {
		// The ctime too, when both know it: a write in place that restores
		// the mtime (rsync -t --inplace, tar, touch -r) keeps the size, the
		// inode and the mtime, never the ctime, which nothing sets back.
		return l.mtimeNs == e.MtimeNs && l.ino == e.Ino && (l.ctimeNs == 0 || e.CtimeNs == 0 || l.ctimeNs == e.CtimeNs)
	}
	return l.mtimeMs == e.MtimeNs/1_000_000
}

// guard is what a guarded step expects the path to still be: the batched
// stat line with the ctime, so a change between the stat and the step that
// keeps the size, inode and mtime (a write in place with the mtime set
// back) is seen. The plain line when the ctime is not known.
func (l volLocal) guard() string {
	if l.cline != "" {
		return l.cline
	}
	return l.raw
}

// statAll stats every path in one exec: size, inode, type and the full
// mtime. It has an answer for each or an error (errVolSyncStalled): with less, a
// step would write over a file that a program has just written, or take a link
// for a file.
func (g volGuestFS) statAll(ctx context.Context, paths []string) (map[string]volLocal, error) {
	out := make(map[string]volLocal, len(paths))
	if len(paths) == 0 {
		return out, nil
	}
	const chunk = 400
	for i := 0; i < len(paths); i += chunk {
		part := paths[i:min(i+chunk, len(paths))]
		// A symlink's line gets "|<target>" appended; raw stays the stat
		// part, which is what the guarded batch compares.
		args := []string{"sh", "-c", volStatAllScript, "sh"}
		for _, p := range part {
			args = append(args, g.abs(p))
		}
		r, err := g.call(ctx, volGuestFileReq{Op: "exec", Cmd: args, TimeoutMs: 30_000}, nil, 35*time.Second)
		stats := strings.Split(r.Stdout, "\x00")
		if err == nil && len(stats) != len(part)+1 {
			err = fmt.Errorf("exit %d, %d of %d answers: %s", r.ExitCode, len(stats)-1, len(part), strings.TrimSpace(r.Error+" "+r.Stderr))
		}
		if err != nil {
			return nil, fmt.Errorf("%w: guest stat: %v", errVolSyncStalled, err)
		}
		for j, p := range part {
			out[p] = volParseLocal(stats[j])
		}
	}
	return out, nil
}

// volStatAllScript stats each argument: "size|ino|type|mtime|ctime", with
// "|<target>\n" appended for a symlink, or MISSING. Each answer ends with a NUL:
// a target can hold any other byte. It only reads.
const volStatAllScript = `for p in "$@"; do l=$(stat -c '%s|%i|%F|%y|%z' -- "$p" 2>/dev/null) || l=MISSING; printf %s "$l"; if [ "$l" != MISSING ] && [ -L "$p" ]; then printf '|'; readlink -- "$p"; fi; printf '\0'; done`

// volParseLocal reads one line of statAll's batched stat. A line without
// the ctime ("size|ino|type|mtime", the format a copy is recorded by) reads
// as before, with no ctime known.
func volParseLocal(line string) volLocal {
	f := strings.SplitN(line, "|", 6)
	if line == "MISSING" || len(f) < 4 {
		return volLocal{}
	}
	size, _ := strconv.ParseInt(f[0], 10, 64)
	ino, _ := strconv.ParseUint(f[1], 10, 64)
	mt, perr := time.Parse("2006-01-02 15:04:05.999999999 -0700", f[3])
	l := volLocal{exists: true, isDir: f[2] == "directory", size: size, ino: ino, raw: strings.Join(f[:4], "|")}
	rest := f[4:]
	if len(rest) > 0 {
		if ct, err := time.Parse("2006-01-02 15:04:05.999999999 -0700", rest[0]); err == nil {
			l.ctimeNs, l.cline = ct.UnixNano(), strings.Join(f[:5], "|")
			rest = rest[1:]
		}
	}
	if f[2] == "symbolic link" && len(rest) > 0 {
		l.isLink, l.target = true, strings.TrimSuffix(strings.Join(rest, "|"), "\n")
	}
	if perr == nil {
		l.mtimeNs, l.mtimeMs = mt.UnixNano(), mt.UnixMilli()
	}
	return l
}

type volGuestFileReq struct {
	Op        string   `json:"op"`
	Path      string   `json:"path,omitempty"`
	Size      int64    `json:"size,omitempty"`
	Mode      uint32   `json:"mode,omitempty"`
	Recurse   bool     `json:"recurse,omitempty"`
	Cmd       []string `json:"cmd,omitempty"`
	TimeoutMs int      `json:"timeout_ms,omitempty"`
	// stage_files: the temp copies, their bytes following in order.
	Files []volStageFileReq `json:"files,omitempty"`
	// swap_files (vol_swap.go): the files, and a conflict copy's label.
	Swaps []volSwapReq `json:"swaps,omitempty"`
	Label string       `json:"label,omitempty"`
	// swap_sqlite (vol_sync_sqlite.go): the databases, and that label.
	Sets []volSwapSet `json:"sets,omitempty"`
	// Root: the mount the paths of a write lie under. The guest agent
	// resolves every directory beneath it without following a symlink, so
	// a guest process that swaps one for a link cannot redirect the write.
	Root string `json:"root,omitempty"`
}

type volGuestFileResp struct {
	OK       bool   `json:"ok"`
	Error    string `json:"error,omitempty"`
	Stderr   string `json:"stderr,omitempty"`
	ExitCode int    `json:"exit_code"`
	Stdout   string `json:"stdout,omitempty"`
	Size     int64  `json:"size,omitempty"`
	IsDir    bool   `json:"is_dir,omitempty"`
	Mtime    int64  `json:"mtime,omitempty"`
	// stage_files: one answer per file, "" for staged. swap_files: one per
	// file (volGuestFS.swapFiles). swap_sqlite: one per act (swapSets).
	Results []string `json:"results,omitempty"`
}

func (g volGuestFS) abs(p string) string { return path.Join(g.root, p) }

// call sends one request, then body (size bytes) when given. No part of it
// goes on past ctx's deadline.
func (g volGuestFS) call(ctx context.Context, r volGuestFileReq, body func(io.Writer) error, timeout time.Duration) (volGuestFileResp, error) {
	var out volGuestFileResp
	left := func(d time.Duration) time.Duration {
		if dl, ok := ctx.Deadline(); ok {
			d = shorter(d, time.Until(dl))
		}
		return d
	}
	if left(timeout) <= 0 {
		return out, fmt.Errorf("%w: %w", errVolNotAsked, context.DeadlineExceeded)
	}
	switch r.Op {
	case "write_file", "replace_file", "stage_files", "swap_files", "swap_sqlite":
		if r.Root == "" && strings.HasPrefix(g.root, "/") {
			r.Root = path.Clean(g.root)
		}
	}
	conn, err := dialGuestVsock(jailDirFor(g.sandboxID), guestPort, left(3*time.Second))
	if err != nil {
		return out, fmt.Errorf("%w: %w", errVolNotAsked, err)
	}
	defer conn.Close()
	_ = conn.SetWriteDeadline(time.Now().Add(left(timeout)))
	if err := writeJSON(conn, r); err != nil {
		return out, err
	}
	if body != nil {
		cw := &countWriter{w: conn}
		if err := body(cw); err != nil {
			return out, err
		}
		if cw.n != r.Size {
			return out, fmt.Errorf("%s %s: sent %d of %d bytes", r.Op, r.Path, cw.n, r.Size)
		}
	}
	if err := readJSON(conn, &out, left(timeout)); err != nil {
		return out, err
	}
	return out, nil
}

// errVolNotAsked is a call that ended before anything was sent.
var errVolNotAsked = errors.New("the guest agent was not asked")

type countWriter struct {
	w io.Writer
	n int64
}

func (c *countWriter) Write(p []byte) (int, error) {
	n, err := c.w.Write(p)
	c.n += int64(n)
	return n, err
}

func (g volGuestFS) stat(ctx context.Context, p string) (volLocal, error) {
	r, err := g.call(ctx, volGuestFileReq{Op: "stat_file", Path: g.abs(p)}, nil, 10*time.Second)
	if err != nil {
		return volLocal{}, err
	}
	if !r.OK {
		if strings.Contains(r.Error, "no such file") || strings.Contains(r.Error, "not a directory") {
			return volLocal{}, nil
		}
		return volLocal{}, fmt.Errorf("guest stat %s: %s", p, r.Error)
	}
	return volLocal{exists: true, isDir: r.IsDir, size: r.Size, mtimeMs: r.Mtime}, nil
}

func (g volGuestFS) exec(ctx context.Context, cmd ...string) error {
	r, err := g.call(ctx, volGuestFileReq{Op: "exec", Cmd: cmd, TimeoutMs: 20_000}, nil, 25*time.Second)
	if err != nil {
		return err
	}
	if !r.OK && r.Error != "" {
		return fmt.Errorf("guest %s: %s", cmd[0], r.Error)
	}
	if r.ExitCode != 0 {
		return fmt.Errorf("guest %s: exit %d: %s", cmd[0], r.ExitCode, strings.TrimSpace(r.Stderr))
	}
	return nil
}

func (g volGuestFS) remove(ctx context.Context, p string, dir bool) error {
	r, err := g.call(ctx, volGuestFileReq{Op: "delete_path", Path: g.abs(p)}, nil, 10*time.Second)
	if err != nil {
		return err
	}
	if !r.OK && !strings.Contains(r.Error, "no such file") {
		return fmt.Errorf("%w: %s", errVolGuestKept, r.Error)
	}
	return nil
}

// errVolGuestKept is the guest's own answer that it did not remove a path.
var errVolGuestKept = errors.New("not removed")

func (g volGuestFS) mkdir(ctx context.Context, p string, e *volimg.Entry) error {
	r, err := g.call(ctx, volGuestFileReq{Op: "mkdir", Path: g.abs(p), Mode: volGuestMode(e.Mode)}, nil, 10*time.Second)
	if err != nil {
		return err
	}
	if !r.OK {
		return fmt.Errorf("guest mkdir %s: %s", p, r.Error)
	}
	return g.chown(ctx, p, e)
}

// volSyncedFolder is the record of a folder the guest already had that the
// sync brought to head's version e (its mode and owner): head's version
// now, by its inode. Without it, a record of the version a sync or the log
// first made it as stayed, and a removal logged against that older version
// (by a writer that never saw head's newer one) took the folder. It is the
// drive log's rmdir guard's: a commit whose base holds the folder keeps it
// as its own (volOwnSinceBase), so a commit of the files the sync wrote into
// it still carries a version of its own.
func volSyncedFolder(p string, e *volimg.Entry, local volLocal) (vold.AdoptEntry, bool) {
	if local.ino == 0 || e.Type != volimg.TypeDir {
		return vold.AdoptEntry{}, false
	}
	return vold.AdoptEntry{Path: p, Vid: volimg.VidString(e.Vid), Ino: local.ino, Dir: true}, true
}

// dirMeta gives an existing directory head's mode and owner, and leaves a
// path that is no longer a directory alone.
func (g volGuestFS) dirMeta(ctx context.Context, p string, e *volimg.Entry) error {
	mode := volGuestMode(e.Mode)
	own := e.UID != 0 || e.GID != 0
	if !own && (mode == 0 || mode&0o1022 == 0) {
		return nil
	}
	script := `[ -d "$3" ] && [ ! -L "$3" ] || exit 0; ` + volMetaScript(own, mode)
	return g.exec(ctx, "sh", "-c", script, "sh", fmt.Sprintf("%d:%d", e.UID, e.GID), fmt.Sprintf("%o", mode), g.abs(p))
}

// volGuestMode is the part of head's mode written into a guest: permission
// and sticky bits. A volume is shared across sandboxes, so setuid and setgid
// never travel with a file, as the gateway never grants them (uploadMode).
func volGuestMode(m uint32) uint32 { return m & 0o1777 }

// volMetaScript sets "$3"'s owner ("$1") and mode ("$2").
func volMetaScript(own bool, mode uint32) string {
	script := `chmod -- "$2" "$3"`
	if mode == 0 {
		script = "true" // no mode recorded: keep the agent's
	}
	if own {
		script = `chown -h -- "$1" "$3" && ` + script
	}
	return script
}

// chown gives p head's owner, and head's mode where the guest agent's
// umask (022: it is the guest's init) narrowed it: a group- or
// other-writable mode, or sticky (setuid and setgid never apply:
// volGuestMode). The mode goes after the chown.
func (g volGuestFS) chown(ctx context.Context, p string, e *volimg.Entry) error {
	mode := volGuestMode(e.Mode)
	own := e.UID != 0 || e.GID != 0
	if !own && mode&0o1022 == 0 {
		return nil
	}
	return g.exec(ctx, "sh", "-c", volMetaScript(own, mode), "sh", fmt.Sprintf("%d:%d", e.UID, e.GID), fmt.Sprintf("%o", mode), g.abs(p))
}

// volLinkScript makes "$2" a link to "$1" if it is still the link the sync saw
// ("$3", its volLocal.guard), or if nothing is there ("$3" empty). Else it
// leaves what a program has put there.
const volLinkScript = `
if [ -n "$3" ]; then
  [ "$(stat -c '%s|%i|%F|%y|%z' -- "$2" 2>/dev/null)" != "$3" ] || ln -sfn -- "$1" "$2"
else
  [ -e "$2" ] || [ -L "$2" ] || ln -s -- "$1" "$2" || [ -e "$2" ] || [ -L "$2" ]
fi`

// symlink makes p head's link in the place of was, which is a link, or gone by
// now. A path the batched stat did not answer for is replaced as it is.
func (g volGuestFS) symlink(ctx context.Context, p, target string, was volLocal) error {
	if was.exists && !was.isDir && was.raw == "" {
		return g.exec(ctx, "ln", "-sfn", target, g.abs(p))
	}
	expect := ""
	if was.isLink {
		expect = was.guard()
	}
	return g.exec(ctx, "sh", "-c", volLinkScript, "sh", target, g.abs(p), expect)
}

// writeFile replaces p atomically with head's content and returns the
// adoption record: the stat the file has once written.
func (g volGuestFS) writeFile(ctx context.Context, p string, e *volimg.Entry, body func(io.Writer) error) (vold.AdoptEntry, error) {
	timeout := 30*time.Second + time.Duration(e.Size/(8<<20))*time.Second
	r, err := g.replaceFile(ctx, p, e, body, timeout)
	if err != nil {
		return vold.AdoptEntry{}, err
	}
	if !r.OK {
		return vold.AdoptEntry{}, fmt.Errorf("guest write %s: %s", p, r.Error)
	}
	if err := g.setMeta(ctx, p, e); err != nil {
		return vold.AdoptEntry{}, err
	}
	l, err := g.stat(ctx, p)
	if err != nil {
		return vold.AdoptEntry{}, err
	}
	return vold.AdoptEntry{Path: p, Vid: volimg.VidString(e.Vid), Size: l.size, MtimeMs: l.mtimeMs}, nil
}

// stageOp writes a staged temp copy: replace_file, or write_file on an agent
// that predates it (a temp name nothing reads until it is renamed into place,
// so a plain write is enough).
func (g volGuestFS) stageOp() string {
	if g.noReplace {
		return "write_file"
	}
	return "replace_file"
}

// volGuestNoReplace: the guest's own agent lacks replace_file (it predates
// volumes; vol_legacy.go serves its volume verbs).
func volGuestNoReplace(ctx context.Context, sandboxID string) bool {
	caps, err := (volGuest{}).nativeCaps(ctx, sandboxID)
	return err == nil && !slices.Contains(caps, vold.GuestCap)
}

// replaceFile puts content at p so that no reader sees a partial file: the
// agent's replace_file, or on an agent that predates it, write_file to a temp
// name beside p and a rename by the staged agent (vol_legacy.go).
func (g volGuestFS) replaceFile(ctx context.Context, p string, e *volimg.Entry, body func(io.Writer) error, timeout time.Duration) (volGuestFileResp, error) {
	mode := volGuestMode(e.Mode)
	if !g.noReplace {
		return g.call(ctx, volGuestFileReq{Op: "replace_file", Path: g.abs(p), Size: int64(e.Size), Mode: mode}, body, timeout)
	}
	tmp := volimg.Join(volimg.ParentOf(p), fmt.Sprintf(".pt-repl.sync%x.tmp", time.Now().UnixNano()))
	r, err := g.call(ctx, volGuestFileReq{Op: "write_file", Path: g.abs(tmp), Size: int64(e.Size), Mode: mode}, body, timeout)
	if err != nil || !r.OK {
		return r, err
	}
	rr, err := volExecCall(ctx, g.sandboxID, volGuestReq{Op: "vol_rename", Path: g.abs(tmp), MountPath: g.abs(p), Mode: uint32(mode)}, 20*time.Second)
	if err != nil {
		return volGuestFileResp{}, err
	}
	return volGuestFileResp{OK: rr.OK, Error: rr.Error + rr.Stderr}, nil
}

// ---- guarded file ops ----

// volGuardScript runs a batch of file ops in the guest. Each op compares the
// path's stat line, ctime included (volLocal.guard), with the one the sync
// decided on, and acts only if it is unchanged, in one process a few microseconds before the rename or unlink:
//
//	D path expect      remove path if it is still expect
//	W path tmp expect  rename tmp over path if path is still expect
//	                   (MISSING: absent); else tmp is dropped and the
//	                   guest's newer version left alone
//
// It prints one line per op: DEL, KEPT, ERR, or "OK <stat of tmp>".
// The stat of tmp is taken before the rename, so it is exactly what head's
// version looks like in place (a rename keeps the inode and the mtime), and
// a write the guest makes after it changes the mtime.
const volGuardScript = `
st() { stat -c '%s|%i|%F|%y' -- "$1" 2>/dev/null || echo MISSING; }
sg() { stat -c '%s|%i|%F|%y|%z' -- "$1" 2>/dev/null || echo MISSING; }
while [ $# -gt 0 ]; do
  op=$1; t=$2; shift 2
  if [ "$op" = D ]; then
    exp=$1; shift
    if [ "$(sg "$t")" = "$exp" ] && rm -f -- "$t"; then echo DEL; else echo KEPT; fi
    continue
  fi
  tmp=$1; exp=$2; shift 2
  id=$(st "$tmp")
  if [ "$id" = MISSING ]; then echo ERR; continue; fi
  if [ "$(sg "$t")" != "$exp" ]; then rm -f -- "$tmp"; echo KEPT; continue; fi
  if mv -f -- "$tmp" "$t"; then echo "OK $id"; else rm -f -- "$tmp"; echo ERR; fi
done`

type volGuardOp struct {
	del               bool
	path, tmp, expect string
}

type volGuardResult struct {
	tag           string // the script's answer: OK, DEL, KEPT, HELD, ERR
	done          bool
	again         bool // not done, and the guest did not change the file either
	size, mtimeMs int64
	raw           string // the stat line of the file as written (the batched stat's format)
}

func (g volGuestFS) guarded(ctx context.Context, ops []volGuardOp) ([]volGuardResult, error) {
	if g.swap && !slices.ContainsFunc(ops, func(o volGuardOp) bool { return !o.del }) {
		if out, err := g.swapDels(ctx, ops); !errors.Is(err, errVolNoSwap) {
			return out, err
		}
	}
	out := make([]volGuardResult, 0, len(ops))
	const chunk = 150
	for i := 0; i < len(ops); i += chunk {
		part := ops[i:min(i+chunk, len(ops))]
		args := []string{"sh", "-c", volGuardScript, "sh"}
		for _, o := range part {
			if o.del {
				args = append(args, "D", g.abs(o.path), o.expect)
			} else {
				args = append(args, "W", g.abs(o.path), g.abs(o.tmp), o.expect)
			}
		}
		r, err := g.call(ctx, volGuestFileReq{Op: "exec", Cmd: args, TimeoutMs: 60_000}, nil, 65*time.Second)
		if err != nil {
			return nil, err
		}
		lines := strings.Split(strings.TrimRight(r.Stdout, "\n"), "\n")
		if r.ExitCode != 0 || len(lines) != len(part) {
			return nil, fmt.Errorf("guest sync batch: exit %d, %d of %d answers: %s", r.ExitCode, len(lines), len(part), strings.TrimSpace(r.Stderr))
		}
		for _, l := range lines {
			tag, rest, _ := strings.Cut(l, " ")
			res := volGuardResult{done: tag == "DEL" || tag == "OK"}
			if f := strings.SplitN(rest, "|", 4); len(f) == 4 {
				res.raw = rest
				res.size, _ = strconv.ParseInt(f[0], 10, 64)
				if mt, err := time.Parse("2006-01-02 15:04:05.999999999 -0700", f[3]); err == nil {
					res.mtimeMs = mt.UnixMilli()
				}
			}
			out = append(out, res)
		}
	}
	return out, nil
}

// stage writes head's content for p to a temp file beside it, a name every
// merge and sync ignores (volimg.IsTransient), and returns its path.
func (g volGuestFS) stage(ctx context.Context, p string, e *volimg.Entry, body func(io.Writer) error) (string, error) {
	tmp := volimg.Join(volimg.ParentOf(p), fmt.Sprintf(".pt-repl.sync%x.tmp", time.Now().UnixNano()))
	timeout := 30*time.Second + time.Duration(e.Size/(8<<20))*time.Second
	var r volGuestFileResp
	var err error
	r, err = g.call(ctx, volGuestFileReq{Op: g.stageOp(), Path: g.abs(tmp), Size: int64(e.Size), Mode: volGuestMode(e.Mode)}, body, timeout)
	if err != nil {
		return "", err
	}
	if !r.OK {
		return "", fmt.Errorf("guest write %s: %s", p, r.Error)
	}
	return tmp, g.chown(ctx, tmp, e)
}

// volGoneDirs are the directories a sync must not make again: the guest had
// each at its commit (B) and removed it since, and head changed only the
// directory's own entry. One that something this sync writes lives under is
// needed after all.
// volLogRemadeFolders are the folders of changes (the mount's commit's
// folder B, head's M) that the drive change log removed from the guest since
// that commit (logApplied: its records, a removal as Gone with the version it
// removed), where head holds a folder made after the removed one: its writer
// removed the folder and made it again. The guest has none, so the sync makes
// head's. Taken as a change of the folder's times alone (or as a removal the
// guest made itself, volGoneDirs), it was left out, while the sync handed the
// mount head's folder all the same: the mount's next commit lacked it, and the
// merge, the mount having been given that folder, took it out of head for
// every mount, its writer's too. The log's removal of the version head still
// holds stays (the writer's removal is on its way to head).
func volLogRemadeFolders(changes []volimg.Change, logApplied []vold.AdoptEntry) map[string]bool {
	var removed map[string]string
	for _, r := range logApplied {
		if r.Gone && r.LogAt > 0 {
			if removed == nil {
				removed = map[string]string{}
			}
			removed[r.Path] = r.Vid
		}
	}
	out := map[string]bool{}
	if len(removed) == 0 {
		return out
	}
	for _, ch := range changes {
		if ch.Del || ch.B == nil || ch.M == nil || ch.B.Type != volimg.TypeDir || ch.M.Type != volimg.TypeDir {
			continue
		}
		// The removal must cover the commit's folder: one newer than it (a
		// sync made head's folder since, and the mount committed it) was not
		// what the log removed, and its absence is the guest's own rmdir.
		if v, ok := removed[ch.Path]; ok && volLogVidNewer(volimg.VidString(ch.M.Vid), v) && !volLogVidNewer(volimg.VidString(ch.B.Vid), v) {
			out[ch.Path] = true
		}
	}
	return out
}

// volSyncFolderMadeAgain reports a folder the guest holds at a path whose
// folder head removed (b, as the mount's commit indexed it) that is not that
// folder: another inode, or the same inode number with another ctime. ext4
// hands a removed folder's inode to the next one made, so a writer that
// removed its folder and made it again a moment later held the new one under
// the old number; matched by the number alone, a sync whose head removed the
// old one (a commit of the mount from before the mkdir) removed the new one,
// and the writer's next commit took it out of head for every mount. A folder
// the guest changed since the commit (a file or folder made or removed in it)
// moves the ctime as well, and stays for the same reason the user's newer
// file does: its next commit and the merge decide it.
func volSyncFolderMadeAgain(b *volimg.Entry, l volLocal) bool {
	if !l.isDir || b == nil || b.Type != volimg.TypeDir || l.ino == 0 || b.Ino == 0 {
		return false
	}
	return l.ino != b.Ino || !volSameCommittedFolder(b, l)
}

// volDropDirTimes drops the directories head holds exactly as the mount's
// commit does but for their times (and so their vid): a sync can change
// nothing there. Such a pair never converges by itself: a directory whose
// children changed takes the mount's own vid at its next commit, and the
// drive-mode merge leaves head's entry for a directory whose times alone
// moved, so every later sync found it again (thousands of directories,
// applied as no-ops, on every sync of a converged mount). A directory with
// a change below it stays: the sync may have to make it again for that.
//
// Not those in remade (volLogRemadeFolders): the guest no longer has them.
func volDropDirTimes(changes []volimg.Change, remade map[string]bool) []volimg.Change {
	same := func(ch volimg.Change) bool {
		b, m := ch.B, ch.M
		return !ch.Del && b != nil && m != nil && b.Type == volimg.TypeDir && m.Type == volimg.TypeDir &&
			b.Mode == m.Mode && b.UID == m.UID && b.GID == m.GID && !remade[ch.Path]
	}
	under := map[string]bool{} // folders of a change that stays
	for _, ch := range changes {
		if same(ch) {
			continue
		}
		for d := volimg.ParentOf(ch.Path); d != "" && !under[d]; d = volimg.ParentOf(d) {
			under[d] = true
		}
	}
	return slices.DeleteFunc(changes, func(ch volimg.Change) bool { return same(ch) && !under[ch.Path] })
}

// volSyncRemoveFiles removes the files head deleted (fileDels, guarded) and
// records each removal as head's (Gone) first, with record (nil: the mount
// keeps no records), the way the change log records its own
// (vol_logapply.go). A commit between a removal and its record (one no hold
// stops: a pause or stop, the stale reap's, an explicit one, or the next
// after a host agent killed in between) read it as this mount's own delete,
// and the change log sent it on as one. The record of a removal the batch
// refuses is taken back (volRefused).
func volSyncRemoveFiles(ctx context.Context, dels []volimg.Change, fileDels []volGuardOp,
	record func(context.Context, []vold.AdoptEntry) error,
	guarded func(context.Context, []volGuardOp) ([]volGuardResult, error)) (applied, kept, again int, err error) {
	if len(fileDels) == 0 {
		return 0, 0, 0, nil
	}
	var gone []vold.AdoptEntry
	if record != nil {
		delVid := map[string]string{}
		for _, ch := range dels {
			if ch.B != nil {
				delVid[ch.Path] = volimg.VidString(ch.B.Vid)
			}
		}
		for _, op := range fileDels {
			if v, ok := delVid[op.path]; ok {
				gone = append(gone, vold.AdoptEntry{Path: op.path, Vid: v, Gone: true})
			}
		}
		if err := record(ctx, gone); err != nil {
			return 0, 0, 0, fmt.Errorf("sync: adopt: %w", err)
		}
	}
	res, err := guarded(ctx, fileDels)
	if err != nil {
		return 0, 0, 0, err
	}
	refused := map[string]bool{}
	for i, r := range res {
		switch {
		case r.done:
			applied++
			continue
		case r.again:
			again++
		default:
			kept++
		}
		refused[fileDels[i].path] = true
	}
	volRefused(ctx, record, gone, refused)
	return applied, kept, again, nil
}

// volRefused takes back the records of the removals that the guest answered it
// did not make: when a program removes such a path later, that is this mount's
// own delete. A removal without an answer may have been made, and keeps its
// record: the next commit then leaves the file on the volume.
func volRefused(ctx context.Context, record func(context.Context, []vold.AdoptEntry) error, gone []vold.AdoptEntry, refused map[string]bool) {
	var back []vold.AdoptEntry
	for _, a := range gone {
		if a.Gone && refused[a.Path] {
			back = append(back, vold.AdoptEntry{Path: a.Path, Vid: a.Vid, Gone: true, Refused: true})
		}
	}
	if len(back) == 0 {
		return
	}
	if err := record(ctx, back); err != nil {
		log.Printf("[host-agent] take back the records of %d removals the guest refused: %v", len(back), err)
	}
}

// volSyncRemoveDirs removes the folders (and links) head deleted, a chunk
// at a time with a yield between chunks, each chunk recorded as head's
// (Gone, head's vid) with record first, as volSyncRemoveFiles does for
// files. Unrecorded, a commit after the removal read an emptied folder's
// rmdir as this mount's own and the change log sent it on, where it could
// remove the folder another writer had made again since. decide says
// whether a path goes (drop), or stays as the guest's newer work (keep); a
// removal the guest refuses (a folder that gained files here) is kept, and
// its record taken back (volRefused).
func volSyncRemoveDirs(ctx context.Context, dels []volimg.Change, decide func(volimg.Change) (drop, keep bool),
	record func(context.Context, []vold.AdoptEntry) error, rm func(context.Context, volimg.Change) error,
	yield func()) (applied, kept int, err error) {
	for i := 0; i < len(dels); i += volSyncYieldEvery {
		if i > 0 {
			yield()
		}
		var chunk []volimg.Change
		for _, ch := range dels[i:min(i+volSyncYieldEvery, len(dels))] {
			switch g, k := decide(ch); {
			case g:
				chunk = append(chunk, ch)
			case k:
				kept++
			}
		}
		if len(chunk) == 0 {
			continue
		}
		var gone []vold.AdoptEntry
		if record != nil {
			for _, ch := range chunk {
				if ch.B != nil {
					gone = append(gone, vold.AdoptEntry{Path: ch.Path, Vid: volimg.VidString(ch.B.Vid), Gone: true})
				}
			}
			if err := record(ctx, gone); err != nil {
				return applied, kept, fmt.Errorf("sync: adopt: %w", err)
			}
		}
		refused := map[string]bool{}
		for _, ch := range chunk {
			if err := rm(ctx, ch); err != nil {
				kept++
				refused[ch.Path] = errors.Is(err, errVolGuestKept)
				continue
			}
			applied++
		}
		volRefused(ctx, record, gone, refused)
	}
	return applied, kept, nil
}

func volGoneDirs(writes []volimg.Change, locals map[string]volLocal) map[string]bool {
	gone := map[string]bool{}
	for _, ch := range writes {
		if ch.M != nil && ch.M.Type == volimg.TypeDir && ch.B != nil && ch.B.Type == volimg.TypeDir && !locals[ch.Path].exists {
			gone[ch.Path] = true
		}
	}
	if len(gone) == 0 {
		return gone
	}
	for _, ch := range writes {
		if gone[ch.Path] {
			continue
		}
		for d := volimg.ParentOf(ch.Path); d != ""; d = volimg.ParentOf(d) {
			delete(gone, d)
		}
	}
	return gone
}

// volSyncLateDels splits head's removals into the few that clear the way
// for a write (paths under one that head turned into a file or a link) and
// the rest, which go after every write of the pass, and not at all in a pass
// cut short. A writer adds its new files before it removes the ones they
// replace (an index of data files is rewritten, then the files it no longer
// names go; git writes objects before the refs that name them and prunes
// only after), so no tree it ever had lacks a file it still named. A sync
// that removed first showed the guest such a tree until its writes landed,
// and a pass cut short kept it until the next one: a folder's index naming
// files already gone, a repo with refs and no objects ("missing blob").
// volSyncSkips reports whether a refusal of the gateway's content guard
// (volimg.Refused: a file head keeps inside its inode, or encrypted) leaves
// one file out of a sync: the guest's copy, if any, stays as it is (never
// zeros, never removed) and the rest of the pass goes on. Any other error
// (or none) is not a skip.
func volSyncSkips(err error, sandboxID, p string) bool {
	if !volimg.Refused(err) {
		return false
	}
	log.Printf("[host-agent] %s: sync: %s left as the guest has it: %v", sandboxID, p, err)
	return true
}

// volSyncFamsReadable drops the SQLite databases (each with its -wal and
// -journal, applied as one set) of which head has a member the content guard
// refuses: the guest keeps its own copy of the whole set.
func volSyncFamsReadable(ctx context.Context, gw *volgw.Gateway, org string, img func() (*volimg.ImageMap, error), fams []*volSQLiteFam, sandboxID string) ([]*volSQLiteFam, error) {
	if len(fams) == 0 {
		return fams, nil
	}
	m, err := img()
	if err != nil {
		return nil, fmt.Errorf("sync: head image: %w", err)
	}
	return slices.DeleteFunc(fams, func(f *volSQLiteFam) bool {
		for _, e := range f.h {
			if e != nil && volSyncSkips(gw.ContentRefusal(ctx, org, m, e), sandboxID, f.key) {
				return true
			}
		}
		return false
	}), nil
}

func volSyncLateDels(dels, writes []volimg.Change) (first, later []volimg.Change) {
	notDir := map[string]bool{}
	for _, ch := range writes {
		if ch.M != nil && ch.M.Type != volimg.TypeDir {
			notDir[ch.Path] = true
		}
	}
	for _, ch := range dels {
		clears := false
		for d := volimg.ParentOf(ch.Path); d != "" && !clears; d = volimg.ParentOf(d) {
			clears = notDir[d]
		}
		if clears {
			first = append(first, ch)
		} else {
			later = append(later, ch)
		}
	}
	return first, later
}

// volSyncStageOrder orders the staged copies the way the writer made them,
// oldest mtime first: a file written after the ones it names (an index, a
// manifest, a ref) lands after them, so a guest reading during the pass, or
// after one cut short, never finds it naming a file that is not there yet.
// A git directory's files still go in the first chunks, its objects before
// anything else: a busy volume never keeps a repo waiting behind a tree of
// other files.
func volSyncStageOrder(staged []volStageItem) {
	slices.SortStableFunc(staged, func(a, b volStageItem) int { return cmp.Compare(a.e.MtimeNs, b.e.MtimeNs) })
	rank := func(p string) int {
		switch {
		case !volInGitDir(p):
			return 2
		case strings.Contains("/"+p, "/.git/objects/"):
			return 0
		default:
			return 1
		}
	}
	sort.SliceStable(staged, func(i, j int) bool { return rank(staged[i].path) < rank(staged[j].path) })
}

// volInGitDir reports whether p is a git directory or inside one.
func volInGitDir(p string) bool {
	return p == ".git" || strings.HasPrefix(p, ".git/") || strings.HasSuffix(p, "/.git") || strings.Contains(p, "/.git/")
}
