//go:build linux

package vold

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"math"
	"math/rand/v2"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/monoclock"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// CommitOpts controls one explicit commit.
type CommitOpts struct {
	Reason string // api | pull | final | helper | flush | background
	// WaitMerge waits for a queued side commit to be merged into head.
	WaitMerge bool
	// NoFreeze takes a crash-consistent epoch (the VM is gone or wedged).
	NoFreeze bool
	// Unmounted takes the epoch without the guest: its filesystem is
	// cleanly unmounted, so the image needs neither a freeze nor a replay.
	Unmounted bool
	// CommandID is the volume.commit host command this commit answers. A
	// commit that lands on the head has the control plane finish it with
	// the result returned here (CommitReq.Command, CommitResult.Finished).
	CommandID string
	// commandIDs: the CommandIDs of the waiters one try answers (commitLoop).
	commandIDs []string
	// ahead: the epoch Commit cut for the caller while another try was in
	// flight (cutAhead). The try that answers it commits up to that epoch
	// and freezes nothing of its own (commitAhead).
	ahead *epoch
	// wantFrozen: a crash epoch below, whose journal cannot be replayed,
	// waits for a frozen cut to carry its writes (unreplayable.go). The try
	// of a running guest takes no crash cut in its place, and cuts even
	// when the freeze left only bookkeeping (thaw noise) on the device.
	wantFrozen bool
}

// commandIDsMax is the most commands one submit names (the control plane
// takes up to 16).
const commandIDsMax = 16

// commitFinish is what the fresh epoch of a try sends for the commands it
// answers (CommitReq.Command): their ids, and when the try began (the
// result's DurationMs, as runCommit measures it).
type commitFinish struct {
	ids []string
	t0  time.Time
}

// CloseOpts controls Close.
type CloseOpts struct {
	// Discard drops uncommitted data. Without it a mount that is still dirty
	// keeps its overlays and keeps retrying its commit with the device gone.
	Discard bool
	// KeepView keeps a read-only view's overlay after a stop that saved the
	// guest's memory: that memory holds the view's filesystem as the overlay
	// has it, so only a reopen of this generation on this host can resume it.
	// Without it a view's overlay goes with the close, as a read-only
	// mount's device always did.
	KeepView bool
}

type commitWaiter struct {
	checkedClean bool // at most one early guest sync per waiting batch
	opts         CommitOpts
	ctx          context.Context
	at           time.Time // when the request arrived
	done         chan commitOutcome
}

type commitOutcome struct {
	res CommitResult
	err error
}

// Commit runs freeze, epoch switch, thaw, upload and the head CAS. It honours
// the mount's minimum commit interval by waiting, never by failing, and
// coalesces with commits already queued.
func (m *Mount) Commit(ctx context.Context, g Guest, o CommitOpts) (CommitResult, error) {
	if m.st.ReadOnly {
		return CommitResult{}, ErrReadOnly
	}
	if m.reopened.Load() || m.gone.Load() {
		// Its loop is stopping or gone: a waiter queued now would wait for
		// its ctx.
		return CommitResult{}, ErrClosed
	}
	if g != nil {
		m.d.setGuest(g)
	}
	ahead, err := m.cutAhead(ctx, o)
	if err != nil {
		// The cut asked the guest and it did not freeze: that is this
		// request's answer, as it would be from its own try. The loop does
		// not freeze the guest a second time for it.
		return CommitResult{}, err
	}
	o.ahead = ahead
	w := &commitWaiter{opts: o, ctx: ctx, at: time.Now(), done: make(chan commitOutcome, 1)}
	release := m.yieldRetries() // a background try retrying does not hold this one up
	select {
	case m.commitCh <- w:
	case <-ctx.Done():
		release()
		return CommitResult{}, ctx.Err()
	case <-m.stopCh:
		release()
		return CommitResult{}, ErrClosed
	}
	var r commitOutcome
	select {
	case r = <-w.done:
	case <-ctx.Done():
		release()
		return CommitResult{}, ctx.Err()
	}
	release()
	if r.err == nil && o.CommandID != "" && slices.Contains(r.res.Finished, o.CommandID) {
		// The control plane recorded this result as the command's at the
		// head CAS: a fast-forward, so nothing of this mount's was queued
		// up to it, and that is the answer.
		return r.res, nil
	}
	if r.err != nil || !o.WaitMerge || (r.res.Outcome != "queued" && len(m.pendingJobs()) == 0) {
		return r.res, r.err
	}
	// The merge wait runs here, in the caller, not in the commit loop: the
	// loop is what commits the guest's writes, and a sync waiting on its
	// merge kept every one of them waiting too (seconds per head move on a
	// busy drive). It covers the side commits queued up to this commit,
	// not ones the guest makes meanwhile, which a hot writer never stops
	// making.
	only := map[string]bool{}
	for _, j := range m.pendingJobs() {
		only[j.JobID] = true
	}
	return m.settleJobs(ctx, r.res, true, only)
}

// FreezeForPause freezes the guest filesystem (held for the pause budget) and
// switches the epoch, leaving the guest frozen. The returned func ends the
// freeze; thawGuest=false skips the guest call when the VM is already down.
//
// frozen=false means the guest could not freeze (no vol1 cap, the caps probe
// or the freeze failed): no epoch is taken. The guest keeps writing up to
// the CH pause, so no commit taken now holds what its memory image expects;
// the caller must not let a memory resume open this mount at the stop's
// commit.
func (m *Mount) FreezeForPause(ctx context.Context, g Guest) (thaw func(thawGuest bool), frozen bool, err error) {
	if m.st.ReadOnly && !m.st.LocalWrites {
		return func(bool) {}, true, nil
	}
	ctx, cancel := context.WithTimeout(ctx, PauseFreezeTimeout)
	defer cancel()
	// A cut ahead holding freezeMu through the guest's sync and freeze
	// (up to ~40 s) is called off: the pause's budget is a third of that,
	// and a pause that gave up waiting would cost the stop its memory image.
	allow := m.preemptCut()
	m.freezeMu.Lock()
	allow()
	if ctx.Err() != nil {
		m.freezeMu.Unlock()
		log.Printf("[vold] %s pause: gave up waiting for the freeze in flight (%v); no epoch taken", m.key(), ctx.Err())
		return func(bool) {}, false, nil
	}
	if g == nil || !m.hasCap(ctx, g) {
		m.freezeMu.Unlock()
		log.Printf("[vold] %s pause: the guest cannot freeze this volume; no epoch taken", m.key())
		return func(bool) {}, false, nil
	}
	if ferr := m.freezeGuest(ctx, g, PauseFreezeHold); ferr != nil {
		m.freezeMu.Unlock()
		log.Printf("[vold] %s pause freeze: %v; no epoch taken", m.key(), ferr)
		return func(bool) {}, false, nil
	}
	m.guestBack("froze for a pause")
	if !m.st.ReadOnly {
		_, err = m.switchEpoch(false)
	}
	thaw = func(thawGuest bool) {
		defer m.freezeMu.Unlock()
		if thawGuest {
			tctx, cancel := context.WithTimeout(context.Background(), thawTimeout)
			defer cancel()
			if terr := g.Thaw(tctx, m.st.SandboxID, m.device.Serial); terr != nil {
				m.thawTimedOut(terr)
				log.Printf("[vold] %s thaw after pause: %v (the guest watchdog thaws it)", m.key(), terr)
			}
			m.lastThaw.Store(monoclock.Now())
		}
	}
	if err != nil {
		thaw(true)
		return func(bool) {}, false, err
	}
	return thaw, true, nil
}

// AwaitFlushed commits every frozen epoch (the final commit of a pause or a
// stop). The guest stays wherever FreezeForPause left it.
func (m *Mount) AwaitFlushed(ctx context.Context) (CommitResult, error) {
	if m.st.ReadOnly {
		return CommitResult{Outcome: "noop", HeadCommitID: m.BaseRef().CommitID, Ref: ptr(m.BaseRef())}, nil
	}
	// A handoff waits for the tries in flight and starts none: neither does
	// a flush once it began (checked again under commitMu, which a flush
	// queued before it can take during the drain).
	if m.d.handoff.Load() {
		return CommitResult{}, ErrHandingOff
	}
	// The wait for a background try's retries ends with them, and the wait
	// for commitMu with ctx: a stop's flush is not held past its deadline.
	release := m.yieldRetries()
	err := m.lockCommit(ctx)
	release()
	if err != nil {
		return CommitResult{}, err
	}
	defer m.commitMu.Unlock()
	if m.d.handoff.Load() {
		return CommitResult{}, ErrHandingOff
	}
	// Checked under commitMu: a caller that waited out the try in flight
	// must not start another on a Mount a reopen took over, or one whose
	// caller gave up meanwhile.
	if m.reopened.Load() {
		return CommitResult{}, ErrClosed
	}
	// A faulted mount's epochs may hold another mapping's bytes, and a
	// fenced generation's can never land: neither is committed here,
	// any more than by runCommit or the loop.
	if err := m.unwritable(); err != nil {
		return CommitResult{}, err
	}
	if err := ctx.Err(); err != nil {
		return CommitResult{}, err
	}
	return m.drainFrozen(withRetryScope(ctx, retryScope{waited: true}))
}

func ptr[T any](v T) *T { return &v }

// commitPinned is commitEpochFinish with a layer set that holds e pinned for
// the whole try, which reads e's files outside any reader's pin. A retire
// (a Close, a fence) does not take commitMu, so without the pin it could
// close them under the try; the pin is released even when the try panics
// (runCommit recovers). Retired before the pin: there is nothing to commit.
func (m *Mount) commitPinned(ctx context.Context, e *epoch, fin *commitFinish) (CommitResult, error) {
	ls := m.acquire()
	defer m.release(ls)
	if !slices.Contains(ls.frozen, e) {
		return CommitResult{}, ErrClosed
	}
	if p := e.unreplayable.Load(); p != nil {
		// Its replay failed for good: no try commits it (unreplayable.go).
		return CommitResult{}, *p
	}
	return m.commitEpochFinish(ctx, e, fin)
}

// commitUploading is commitPinned with uploading set for the try: an API
// commit meanwhile cuts its epoch ahead. It is cleared even when the try
// panics (runCommit recovers): left set, every API commit would cut ahead.
func (m *Mount) commitUploading(ctx context.Context, e *epoch, fin *commitFinish) (CommitResult, error) {
	m.uploading.Store(true)
	defer m.uploading.Store(false)
	return m.commitPinned(ctx, e, fin)
}

// drainFrozen commits frozen epochs oldest first. Callers hold commitMu.
func (m *Mount) drainFrozen(ctx context.Context) (CommitResult, error) {
	base := m.BaseRef().CommitID
	res := CommitResult{CommitID: base, Outcome: "noop", HeadCommitID: base, Overwritten: []Overwrite{}, Skipped: []Overwrite{}}
	for {
		if m.tooLarge.Load() {
			if err := m.foldStuck(); err != nil {
				return res, err
			}
		}
		e := m.oldestFrozen()
		if e == nil {
			if res.Ref == nil {
				res.Ref = ptr(m.BaseRef())
			}
			return res, nil
		}
		r, err := m.commitPinned(ctx, e, nil)
		if err != nil && e.unreplayable.Load() != nil {
			// A crash epoch no replay makes clean: the epoch cut after it
			// carries its writes, if there is one yet.
			done, ferr := m.supersedeUnreplayable(e)
			if ferr != nil {
				return r, ferr
			}
			if done {
				continue
			}
		}
		if err != nil {
			return r, err
		}
		res = r
	}
}

// An explicit commit that arrives while another try uploads (a cadence
// commit of a large epoch) cuts its own epoch at once, as a pause does
// (FreezeForPause): the guest is synced, frozen for a moment and the epoch
// switched now, not when that try ends. The caller's commit then holds what
// the guest wrote up to the request, and a guest that keeps writing no
// longer grows it by everything written while the request queued. Order is
// kept: epochs land oldest first (the one in flight, then this one), and
// the epoch is the same point-in-time cut freezeSwitch takes for any
// commit. Nothing is cut when a try is not uploading, when another freeze
// or a switch is under way, or when the guest is clean or cannot freeze:
// the request then waits and takes its epoch as before.

// cutAhead takes the epoch of an explicit API commit while another try
// uploads; nil when it took none. An error is a guest that did not freeze
// (counted once toward the crash fallback): the caller's answer.
//
// A cut gives way to a pause, a stop, a hold and a handoff or shutdown: it
// does not start while one is pending (cutBlocked), and one under way is
// cancelled (preemptCut, stopCut, the daemon's ctx). Its request then
// waits and takes its epoch as before, and nothing of the cancelled sync or
// freeze counts as a failure of the guest.
func (m *Mount) cutAhead(ctx context.Context, o CommitOpts) (*epoch, error) {
	if o.Reason != "api" || o.NoFreeze || o.Unmounted || m.closed.Load() || m.tooLarge.Load() || !m.uploading.Load() || m.cutBlocked() {
		return nil, nil
	}
	if !m.switchMu.TryLock() {
		return nil, nil
	}
	defer m.switchMu.Unlock()
	if !m.uploading.Load() || m.reopened.Load() || m.faulted.Load() {
		return nil, nil
	}
	ctx, done, ok := m.beginCut(ctx)
	if !ok {
		return nil, nil
	}
	defer done()
	m.awaitCopySteps(ctx)
	if cutPreempted(ctx) {
		return nil, nil
	}
	e, pause, err := m.freezeSwitch(ctx, o)
	if err != nil {
		if cutPreempted(ctx) {
			log.Printf("[vold] %s commit: the cut ahead of the try in flight gave way (%v)", m.key(), context.Cause(ctx))
			return nil, nil
		}
		log.Printf("[vold] %s commit: no epoch cut ahead of the try in flight: %v", m.key(), err)
		m.noteFailure(err)
		return nil, err
	}
	if e == nil {
		return nil, nil
	}
	e.pause = pause
	log.Printf("[vold] %s commit: epoch %d cut at the request, behind the try in flight", m.key(), e.id)
	return e, nil
}

// errCutPreempted is the cause a cut ahead is cancelled with: a pause, a
// stop, a hold, a handoff or a shutdown needs the guest's freeze.
var errCutPreempted = errors.New("vold: a cut ahead gave way to a pause, a hold or a shutdown")

// cutPreempted reports whether ctx is a cut ahead's that was called off.
func cutPreempted(ctx context.Context) bool {
	return ctx.Err() != nil && errors.Is(context.Cause(ctx), errCutPreempted)
}

// cutBlocked reports whether a cut ahead must not start: a pause or a
// shutdown waits for freezeMu, a hold is on, or the daemon is handing off
// or stopping.
func (m *Mount) cutBlocked() bool {
	if m.cutBarred.Load() > 0 || m.held(time.Now()) {
		return true
	}
	return m.d != nil && (m.d.handoff.Load() || m.d.ctx != nil && m.d.ctx.Err() != nil)
}

// beginCut registers a cut ahead's cancel. The check after the
// registration pairs with preemptCut and HoldFor, which set their flag
// before they look for a cut: either the cut sees the flag or they see it.
func (m *Mount) beginCut(ctx context.Context) (context.Context, func(), bool) {
	cctx, cancel := context.WithCancelCause(ctx)
	unlink := func() bool { return false }
	if m.d != nil && m.d.ctx != nil {
		unlink = context.AfterFunc(m.d.ctx, func() { cancel(errCutPreempted) })
	}
	m.cutMu.Lock()
	m.cutCancel = cancel
	m.cutMu.Unlock()
	done := func() {
		m.cutMu.Lock()
		m.cutCancel = nil
		m.cutMu.Unlock()
		unlink()
		cancel(nil)
	}
	if m.cutBlocked() {
		done()
		return nil, nil, false
	}
	return cctx, done, true
}

// stopCut cancels the cut ahead in flight, if any.
func (m *Mount) stopCut() {
	m.cutMu.Lock()
	if m.cutCancel != nil {
		m.cutCancel(errCutPreempted)
	}
	m.cutMu.Unlock()
}

// preemptCut keeps cuts ahead from starting until the returned func is
// called, and cancels the one in flight.
func (m *Mount) preemptCut() (allow func()) {
	m.cutBarred.Add(1)
	m.stopCut()
	return sync.OnceFunc(func() { m.cutBarred.Add(-1) })
}

// aheadOf is the newest epoch the waiters cut ahead, when every one of
// them cut one (a waiter that did not needs a fresh epoch).
func aheadOf(waiters []*commitWaiter) *epoch {
	var newest *epoch
	for _, w := range waiters {
		e := w.opts.ahead
		if e == nil {
			return nil
		}
		if newest == nil || e.id > newest.id {
			newest = e
		}
	}
	return newest
}

// commitAhead commits the frozen epochs oldest first up to o.ahead, and
// takes no epoch of its own. ok=false hands the try back to the usual path
// (drainFrozen, then a fresh epoch) before it starts: the epoch is gone
// from the stack without having landed, or a tree too large to index waits
// for a fresh epoch to fold into.
func (m *Mount) commitAhead(ctx context.Context, o CommitOpts, switched, relock func()) (CommitResult, error, bool) {
	t0 := time.Now()
	base := m.BaseRef()
	res := CommitResult{CommitID: base.CommitID, Outcome: "noop", HeadCommitID: base.CommitID, Ref: &base, Overwritten: []Overwrite{}, Skipped: []Overwrite{}}
	if o.ahead.landed.Load() {
		// A try before this one committed it: the base holds it.
		return res, nil, true
	}
	if m.tooLarge.Load() || !m.isFrozen(o.ahead) {
		return res, nil, false
	}
	// The epoch is taken: holds and further cuts need not wait for the
	// upload.
	switched()
	var fin *commitFinish
	if len(o.commandIDs) > 0 {
		fin = &commitFinish{ids: o.commandIDs, t0: t0}
	}
	m.uploading.Store(true)
	defer m.uploading.Store(false)
	for {
		if o.ahead.landed.Load() {
			return res, nil, true
		}
		if m.tooLarge.Load() || !m.isFrozen(o.ahead) {
			// A tree too large to index: folded (or about to be) into a
			// newer frozen epoch, which then holds this one's writes.
			r, err := m.drainFrozen(ctx)
			return r, err, true
		}
		e := m.oldestFrozen()
		var f *commitFinish
		if e == o.ahead {
			f = fin
		}
		r, err := m.commitPinned(ctx, e, f)
		if treeTooLarge(err) || unreplayable(err) {
			// An older epoch holds a tree too large to index, or is a
			// crash epoch no replay makes clean: the usual path folds it
			// into a newer one (taking a fresh epoch when there is none),
			// rather than failing the caller with it.
			relock()
			return r, nil, false
		}
		if err != nil {
			return r, err, true
		}
		res = r
		if e == o.ahead {
			if len(res.Finished) == 0 {
				res.DurationMs = time.Since(t0).Milliseconds()
			}
			return res, nil, true
		}
	}
}

// isFrozen reports whether e is still in the mount's frozen stack.
func (m *Mount) isFrozen(e *epoch) bool {
	return slices.Contains(m.ls.Load().frozen, e)
}

func (m *Mount) hasCap(ctx context.Context, g Guest) bool {
	if c := m.caps.Load(); c != nil {
		return slices.Contains(*c, GuestCap)
	}
	cctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	caps, err := g.Caps(cctx, m.st.SandboxID)
	if err != nil {
		return false
	}
	m.caps.Store(&caps)
	return slices.Contains(caps, GuestCap)
}

// errNoFreeze fails a commit of a running guest that could not be frozen.
// It is retried like any failed commit; the epoch is never taken without the
// freeze while the guest runs (see freezeSwitch).
// ErrCodeGuestWritingHard: a commit that needed the guest's sync was not
// taken because that sync timed out, and freezing in its place would hold
// every writer of the filesystem while it writes back (prod 2026-11-04).
const ErrCodeGuestWritingHard = "guest_writing_hard"

func errNoFreeze(why string) error {
	return &CodedError{Code: "commit_failed", Msg: "the guest filesystem could not be frozen: " + why, Retryable: true}
}

// freezeSwitch takes a point-in-time epoch: with the guest frozen (a few ms
// of paused writes), or, when the VM is down, at a write boundary.
//
// A guest that will not freeze fails the commit, which retries. Once that
// has gone on for CrashFallbackAfter (and crashFallbackTries tries), the
// commit takes a crash-consistent epoch of the running guest instead
// (noFreeze): the device as it stands, which is what a power loss would
// leave, so a wedged guest agent cannot hold off every save. The epoch's
// journal replay is kept off the device the guest reads (shieldReplay): it
// would otherwise show the running guest a journal it never wrote (empty,
// recovery flag cleared), and a later crash epoch would replay nothing and
// drop committed transactions. Every try still asks for the freeze first,
// so the first one that answers ends the fallback.
func (m *Mount) freezeSwitch(ctx context.Context, o CommitOpts) (*epoch, time.Duration, error) {
	// A pause holds freezeMu while it waits for commitMu (AwaitFlushed); the
	// pause already switched the epoch, so there is nothing to take here.
	if !m.freezeMu.TryLock() {
		return nil, 0, nil
	}
	defer m.freezeMu.Unlock()
	// The superblock alone never counts: a freeze, a thaw and an unmount
	// each rewrite it, and it holds no file data.
	if o.Unmounted {
		// The guest unmounted the filesystem: everything it did is on the
		// device.
		cut := time.Now().UnixNano()
		if m.activeClean(!o.wantFrozen) {
			m.cleanCut.Store(cut)
			return nil, 0, nil
		}
		e, err := m.switchEpochAt(false, false, cut)
		return e, 0, err
	}
	if o.NoFreeze || m.closed.Load() {
		// The VM is down (or wedged and about to be): nothing writes.
		if m.activeClean(true) {
			return nil, 0, nil
		}
		e, err := m.switchEpoch(true)
		return e, 0, err
	}
	// The bounded RPO (M0): a cadence commit past the cut deadline asks the
	// guest for nothing. Its sync and its freeze each cost time the guest
	// decides, and a guest writing hard (or not answering) is exactly the
	// one whose save must not wait on it.
	cut, age, rpo := m.rpoBudget(o)
	// Past the deadline, a mount whose crash-consistent saves cost a long
	// journal replay gives the guest's sync a short budget first
	// (fixedcost.go): a guest that answers inside it is frozen as briefly
	// as any cadence commit's, and one that does not is cut at once.
	var pastCut time.Duration
	if rpo && age >= cut && !o.wantFrozen {
		pastCut = m.crashSyncBudget()
		if pastCut <= 0 || !m.guestHas(GuestSyncCap) {
			return m.rpoCrashCut(errNoFreeze(fmt.Sprintf("unsaved for %s, past the RPO's cut deadline of %s", age.Round(time.Second), cut)))
		}
	}
	g := m.d.guest()
	if g == nil {
		return m.noFreezeFor(o, errNoFreeze("no guest channel"))
	}
	if !m.hasCap(ctx, g) {
		if cutPreempted(ctx) {
			return nil, 0, context.Cause(ctx)
		}
		if m.activeClean(true) {
			return nil, 0, nil
		}
		return m.noFreezeFor(o, errNoFreeze("the guest agent does not answer with the vol1 capability"))
	}
	// A guest that can sync one filesystem writes its dirty pages back
	// first, without pausing anything. When that leaves the active epoch
	// clean, everything the guest wrote before this commit is already
	// committed: no freeze at all. Otherwise the freeze below has little
	// left to write back.
	var tSync time.Duration
	// From the guest sync on, the FLUSHes the guest sends are this commit's
	// own write-back (see Mount.freezing).
	m.freezing.Store(true)
	defer m.freezing.Store(false)
	if gs, ok := g.(GuestSyncer); ok && m.guestHas(GuestSyncCap) {
		ts := time.Now()
		sctx, scancel := ctx, context.CancelFunc(func() {})
		if pastCut > 0 {
			sctx, scancel = context.WithTimeout(ctx, pastCut)
		} else if rpo {
			// The sync may use what is left of the cut deadline, no more.
			sctx, scancel = context.WithTimeout(ctx, max(cut-age, time.Second))
		}
		serr := gs.Sync(sctx, m.st.SandboxID, m.device.Serial)
		scancel()
		tSync = time.Since(ts)
		if serr != nil && cutPreempted(ctx) {
			// Called off, not the guest failing: nothing counts.
			return nil, 0, context.Cause(ctx)
		}
		if serr != nil && pastCut > 0 {
			// Past the deadline only a guest that synced in time is frozen.
			log.Printf("[vold] %s guest sync past the RPO's cut deadline: %v; saving crash-consistently", m.key(), serr)
			return m.rpoCrashCut(errNoFreeze(fmt.Sprintf("unsaved for %s, past the RPO's cut deadline of %s, and the guest's sync did not answer in %s: %v",
				age.Round(time.Second), cut, pastCut, serr)))
		}
		if serr != nil {
			// A sync that ran out of time is the guest writing faster than
			// its device takes it: a freeze now would write all of that back
			// with the guest's writers held, and outrun its own deadline.
			if isTimeout(serr) && rpo && !o.wantFrozen {
				// Under a bounded RPO a guest that cannot sync in time is
				// saved from the host side at once: it is writing hard, and
				// every retry of the sync would only cost more of the bound.
				log.Printf("[vold] %s guest sync: %v; saving crash-consistently (bounded RPO)", m.key(), serr)
				return m.rpoCrashCut(errNoFreeze("the guest's own sync timed out (it writes faster than its device takes it): " + serr.Error()))
			}
			if isTimeout(serr) && m.deferCommit(o, tSync, true) {
				// The guest did not answer in time: a put-off try counts
				// toward the crash fallback like a freeze that failed.
				m.noFreezeTry(time.Now())
				return nil, 0, nil
			}
			// Past the deferral, a cadence commit still does not freeze a
			// guest whose sync timed out. The freeze would write back
			// everything the sync could not, with every writer of that
			// filesystem held, and outrun its own deadline; its thaw then
			// queues behind it in the guest and the next cycle freezes
			// again. Prod 2026-11-04 03:49-03:58, main2: a pnpm install on
			// /work, /home and / at once, its three volumes frozen in turn
			// for nine minutes, exec, keepalive and every shell blocked
			// behind them. The commit fails and retries instead, and a run
			// of them falls back to a crash-consistent save (noFreeze), so
			// the RPO stays bounded without holding the guest.
			if isTimeout(serr) && o.cadenceCommit() {
				log.Printf("[vold] %s guest sync: %v; not freezing a guest that writes faster than its device takes it", m.key(), serr)
				return m.noFreezeFor(o, errNoFreeze("the guest's own sync timed out (it writes faster than its device takes it): "+serr.Error()))
			}
			// A volume sync's commit (a drive-log mount, /home) must hold
			// what the guest wrote up to now, so it can neither be put off
			// nor taken crash-consistently. Freezing for it holds the same
			// writers the same way, so it fails instead (ErrCodeGuestWritingHard):
			// the volume sync is put off like a stalled one and runs again.
			if isTimeout(serr) && o.Reason == "sync" {
				log.Printf("[vold] %s guest sync: %v; volume sync put off: the guest writes faster than its device takes it", m.key(), serr)
				return nil, 0, &CodedError{Code: ErrCodeGuestWritingHard, Retryable: true,
					Msg: "the guest's own sync timed out (it writes faster than its device takes it), so the volume is not frozen for this sync: " + serr.Error()}
			}
			log.Printf("[vold] %s guest sync: %v; freezing without it", m.key(), serr)
		} else if m.activeClean(true) && !o.wantFrozen {
			m.guestBack("synced")
			m.deferSince = time.Time{}
			m.putOff.Store(nil)
			m.cleanCut.Store(ts.UnixNano())
			return nil, 0, nil
		} else if pastCut <= 0 && m.deferCommit(o, tSync, false) {
			// Past the deadline the commit is not put off: the guest just
			// answered, and the freeze is what saves it without a replay.
			return nil, 0, nil
		}
	}
	m.deferSince = time.Time{}
	m.putOff.Store(nil)
	t0 := time.Now()
	if err := m.freezeGuest(ctx, g, CommitFreezeHold); err != nil {
		if cutPreempted(ctx) {
			return nil, 0, context.Cause(ctx)
		}
		if m.activeClean(true) {
			return nil, 0, nil
		}
		return m.noFreezeFor(o, errNoFreeze(err.Error()))
	}
	// The guest is frozen. A panic before the thaw below (a fault reading
	// the epoch files) thaws it on the way out instead of leaving its
	// writers held until the guest's own watchdog.
	thawed := false
	defer func() {
		if !thawed {
			tctx, cancel := context.WithTimeout(context.Background(), thawTimeout)
			_ = g.Thaw(tctx, m.st.SandboxID, m.device.Serial)
			cancel()
		}
	}()
	m.guestBack("froze")
	// The freeze wrote back the guest's dirty pages, so only now does the
	// active epoch say whether there is anything to commit.
	tFrozen := time.Since(t0)
	var e *epoch
	var err error
	if !m.activeClean(!o.wantFrozen) {
		e, err = m.switchEpochAt(false, false, t0.UnixNano())
	} else {
		m.cleanCut.Store(t0.UnixNano())
	}
	tSwitched := time.Since(t0)
	thawed = true
	tctx, cancel := context.WithTimeout(context.Background(), thawTimeout)
	terr := g.Thaw(tctx, m.st.SandboxID, m.device.Serial)
	cancel()
	m.lastThaw.Store(monoclock.Now())
	pause := time.Since(t0)
	m.lastPause.Store(int64(pause))
	if pause > 30*time.Millisecond {
		log.Printf("[vold] %s pause %s: freeze=%s switch=%s thaw=%s", m.key(), pause.Round(time.Millisecond),
			tFrozen.Round(time.Millisecond), (tSwitched - tFrozen).Round(time.Millisecond), (pause - tSwitched).Round(time.Millisecond))
	}
	if terr != nil {
		m.thawTimedOut(terr)
		log.Printf("[vold] %s thaw: %v (the guest watchdog thaws it)", m.key(), terr)
	}
	if e != nil {
		e.sync = tSync
	}
	return e, pause, err
}

// noFreezeFor is noFreezeAs for commit o: a cadence commit under a bounded RPO
// is taken crash-consistently once its oldest write passes the cut deadline.
// Any other commit (an explicit one, a drive sync, which must hold the
// guest's page cache) keeps the older run of failures.
func (m *Mount) noFreezeFor(o CommitOpts, err error) (*epoch, time.Duration, error) {
	if o.wantFrozen {
		// Another crash cut would only meet the same journal.
		return nil, 0, m.waitFrozen(err)
	}
	_, _, rpo := m.rpoBudget(o)
	return m.noFreezeAs(err, false, rpo)
}

// rpoCrashCut is noFreeze for a cadence commit under a bounded RPO that
// must be taken now: it skips the run of failures noFreeze waits for.
func (m *Mount) rpoCrashCut(err error) (*epoch, time.Duration, error) {
	e, pause, cerr := m.noFreezeAs(err, true, true)
	if e != nil && cerr == nil {
		m.rpoCuts.Add(1)
	}
	return e, pause, cerr
}

// rpoBudget is, for a cadence commit of a mount with a bounded RPO
// (Policy.RpoTargetS) on a host that can replay a journal, the cut deadline
// (rpoCutAfter) and the age of the mount's oldest unsaved write. ok is false
// for any other commit: explicit ones freeze as they always did.
func (m *Mount) rpoBudget(o CommitOpts) (cut, age time.Duration, ok bool) {
	t := m.st.Policy.rpoTarget()
	if t <= 0 || !o.cadenceCommit() || m.d.cfg.Journal == nil {
		return 0, 0, false
	}
	if since := m.UnsavedSince(); !since.IsZero() {
		age = time.Since(since)
	}
	return rpoCutAfter(t), age, true
}

// noFreezeAs answers a commit of a running guest that did not freeze (err).
// It fails the commit until a run of such failures, with no freeze of the
// guest in between (guestBack) and none more than CrashFallbackAfter apart,
// has lasted CrashFallbackAfter and crashFallbackTries tries. From then on
// it takes a crash-consistent epoch of the guest as it runs: what reached
// the device is saved, what is still in the guest's page cache is not (a
// power loss loses the same). Only with a journal replayer: the epoch's
// image is only a clean filesystem after its replay.
//
// While hostStallMounts or more mounts of this host are failing their
// freezes together, the host itself is stalled (prod node-5, 2026-11-02:
// 58 guests unreachable for 6 minutes, all of which came back): it waits
// for that to clear, up to crashFallbackCeiling. An active epoch that holds
// nothing but the copies the last shield made (onlyShield) is not committed
// again. Callers hold commitMu and freezeMu.
//
// With force set (rpoCrashCut) the crash-consistent
// epoch is taken at once. With bounded set (a cadence commit under a bounded
// RPO, rpoBudget) a mount whose oldest unsaved write is past the cut deadline
// is taken at once too, and the wait for a host-wide stall to clear ends at
// half the target.
func (m *Mount) noFreezeAs(err error, force, bounded bool) (*epoch, time.Duration, error) {
	now := time.Now()
	failing := m.noFreezeTry(now)
	stuck := now.Sub(m.noFreezeSince)
	ceilingOver := stuck >= crashFallbackCeiling
	if t := m.st.Policy.rpoTarget(); bounded && t > 0 && m.d.cfg.Journal != nil {
		var age time.Duration
		if since := m.UnsavedSince(); !since.IsZero() {
			age = now.Sub(since)
		}
		force = force || age >= rpoCutAfter(t)
		ceilingOver = ceilingOver || age >= time.Duration(t)*time.Second/2
	}
	if m.d.cfg.Journal == nil || !force && (stuck < CrashFallbackAfter || m.noFreezeTries < crashFallbackTries) {
		return nil, 0, err
	}
	if failing >= hostStallMounts && !ceilingOver {
		if !m.noFreezeStall {
			m.noFreezeStall = true
			log.Printf("[vold] %s no crash-consistent save yet: %d mounts on this host fail their freezes at once (%v)", m.key(), failing, err)
		}
		return nil, 0, err
	}
	ls := m.ls.Load()
	if m.activeClean(true) || m.onlyShield(ls.active) {
		return nil, 0, nil
	}
	e, serr := m.switchEpochAs(true, true)
	if serr != nil || e == nil {
		return e, 0, serr
	}
	log.Printf("[vold] %s commit %s: crash-consistent, without a freeze: the guest has not frozen for %s (%d tries; %v)",
		m.key(), e.commitID, stuck.Round(time.Second), m.noFreezeTries, err)
	return e, 0, nil
}

// noFreezeTry counts a commit try the guest did not answer in time into
// the run noFreeze falls back from, and returns how many mounts of this
// host are failing theirs (noteNoFreeze). Callers hold freezeMu.
func (m *Mount) noFreezeTry(now time.Time) int {
	if !m.noFreezeLast.IsZero() && now.Sub(m.noFreezeLast) > CrashFallbackAfter {
		m.noFreezeSince, m.noFreezeTries, m.noFreezeStall = time.Time{}, 0, false // a new run
	}
	if m.noFreezeSince.IsZero() {
		m.noFreezeSince = now
	}
	m.noFreezeTries++
	m.noFreezeLast = now
	return m.d.noteNoFreeze(m, now)
}

// guestBack ends a run of commits without a freeze: the guest answered
// (how). Callers hold freezeMu.
func (m *Mount) guestBack(how string) {
	if m.noFreezeSince.IsZero() {
		return
	}
	log.Printf("[vold] %s the guest %s again after %s of failed freezes (%d tries): saving normally", m.key(), how,
		time.Since(m.noFreezeSince).Round(time.Second), m.noFreezeTries)
	m.noFreezeSince, m.noFreezeLast, m.noFreezeTries, m.noFreezeStall = time.Time{}, time.Time{}, 0, false
	m.d.clearNoFreeze(m)
}

// onlyShield reports whether epoch e holds nothing but the units the last
// shieldReplay copied into it: no guest write has reached it.
func (m *Mount) onlyShield(e *epoch) bool {
	return e.firstWrite.Load() == 0 && m.shieldEp.Load() == int64(e.id)+1 && e.bm.setUnits.Load() <= m.shieldUnits.Load()
}

// shieldReplay keeps the journal replay of a live crash epoch e (sc) off
// the device its running guest reads. The replay is the commit's image and,
// once the commit lands, the base; the guest must go on seeing the device
// it wrote, journal and recovery flag included, or a later crash epoch
// would replay nothing. Guest reads never see a live epoch's replay
// (replayFor), so only the base after the landing is at stake: each unit
// the replay changed, unless a newer layer already holds it, is copied as
// it read before the replay (pre) into the epoch right above e (the active
// one, or a newer frozen one). Those copies go out with that epoch's
// commit, whose image is then again the device as the guest has it.
//
// It works in batches of shieldBatch units: each is read and compared
// without a lock, then copied with guest writes held off (wmu), and
// whether a newer layer holds a unit is checked again under that lock, so
// no guest write lands between the check and the copy. Memory and the time
// writes are held stay bounded whatever the guest left in its journal.
// Callers hold commitMu, and publish sc only after it returns.
func (m *Mount) shieldReplay(ctx context.Context, e *epoch, sc *Scratch, pre ImageView) (int, error) {
	n, _, err := m.settleReplay(ctx, e, sc, pre, true)
	return n, err
}

// settleReplay drops every unit of the replay sc that holds what pre (the
// epoch as the guest wrote it) already has: the commit's image is the same
// without it, and the commit need not compose it nor the shield copy it. Most
// of a replay is that: blocks the guest had already checkpointed home. With
// shield set (a live crash epoch) the rest is kept off the guest's device as
// shieldReplay says. It returns the units copied up and the units dropped.
func (m *Mount) settleReplay(ctx context.Context, e *epoch, sc *Scratch, pre ImageView, shield bool) (int, int, error) {
	units := sc.Units()
	pb := make([]byte, shieldBatch*UnitSize)
	rb := make([]byte, UnitSize)
	keep := make([]int64, 0, shieldBatch)
	n, dropped := 0, 0
	for len(units) > 0 {
		if err := ctx.Err(); err != nil {
			return n, dropped, err
		}
		// A batch is local reads and copies: progress, as the replay's
		// reads are (Scratch.ReadAt), for a replay of many units.
		progressed(ctx)
		batch := units[:min(len(units), shieldBatch)]
		units = units[len(batch):]
		keep = keep[:0]
		for _, u := range batch {
			b := pb[len(keep)*UnitSize : (len(keep)+1)*UnitSize]
			if err := pre.ReadAt(ctx, b, u*UnitSize); err != nil {
				return n, dropped, err
			}
			if err := sc.readUnit(u, 0, rb); err != nil {
				return n, dropped, err
			}
			if bytes.Equal(b, rb) {
				sc.drop(u)
				dropped++
			} else {
				keep = append(keep, u)
			}
		}
		if len(keep) == 0 || !shield {
			continue
		}
		k, err := m.copyUpShield(e, keep, pb)
		n += k
		if err != nil {
			return n, dropped, err
		}
	}
	return n, dropped, nil
}

// shieldBatch is how many units shieldReplay reads, compares and copies at
// a time (1 MiB of copies).
const shieldBatch = 256

// copyUpShield copies keep (their bytes back to back in pb) into the epoch
// right above e, each unless a layer above e holds it, with guest writes
// held off.
func (m *Mount) copyUpShield(e *epoch, keep []int64, pb []byte) (int, error) {
	m.wmu.Lock()
	defer m.wmu.Unlock()
	m.lsMu.Lock()
	defer m.lsMu.Unlock()
	ls := m.ls.Load()
	var above []*epoch // newest first
	if ls.active != nil {
		above = append(above, ls.active)
	}
	for _, f := range ls.frozen {
		if f == e {
			break
		}
		above = append(above, f)
	}
	if len(above) == 0 {
		return 0, fmt.Errorf("no epoch above crash epoch %d to keep its replay off the device", e.id)
	}
	to := above[len(above)-1]
	n := 0
	for i, u := range keep {
		held := false
		for _, a := range above {
			if a.bm.state(u) != unitNone || a.rp().Has(u) {
				held = true
				break
			}
		}
		if held {
			continue
		}
		if _, err := to.ovl.WriteAt(pb[i*UnitSize:(i+1)*UnitSize], u*UnitSize); err != nil {
			return n, fmt.Errorf("keep the replay of epoch %d off the device: %w", e.id, err)
		}
		if err := to.bm.setWritten(u, u+1); err != nil {
			return n, fmt.Errorf("keep the replay of epoch %d off the device: %w", e.id, err)
		}
		to.bm.bump(u/unitsPerBlock, u/unitsPerBlock) // what the write-behind stored of it is stale
		m.markFlushDirty(u/unitsPerBlock, u/unitsPerBlock)
		n++
	}
	if n > 0 {
		if m.shieldEp.Load() == int64(to.id)+1 {
			m.shieldUnits.Add(int64(n))
		} else {
			m.shieldEp.Store(int64(to.id) + 1)
			m.shieldUnits.Store(int64(n))
		}
	}
	return n, nil
}

// replayTimes is where a crash epoch's journal replay spent its time: the
// wait for a live replay slot, the helper (its walk of the log and the
// host's answers to its reads), and the settle pass (settleReplay, the
// shield included); cold is the base reads of the mount that missed the
// host's cache meanwhile.
type replayTimes struct {
	start                time.Time
	slot, helper, shield time.Duration
	cold                 int64
}

func (t replayTimes) text(st ReplayStats) string {
	r := func(d time.Duration) time.Duration { return d.Round(time.Millisecond) }
	return fmt.Sprintf("slot %s, helper %s, settle %s; host answered %d reads (%d MiB) in %s, %d cold; %d writes",
		r(t.slot), r(t.helper), r(t.shield), st.Reads, st.ReadBytes>>20, r(st.ReadTime), t.cold, st.Writes)
}

// liveReplays bounds the journal replays of live crash epochs that run at
// once on this host (each is a pt-volfs run and a shield pass). A commit
// holds its slot for those only, never for the rest of the commit
// (commitEpochFinish gives it back once the replay is settled).
var liveReplays = make(chan struct{}, liveReplayMax)

const liveReplayMax = 2

// liveReplaysDone counts the slots given back: a commit waiting for one
// sees the replays ahead of it finish.
var liveReplaysDone atomic.Int64

// liveReplayTick is how often a commit waiting for a slot looks whether a
// replay ahead of it finished.
var liveReplayTick = time.Second

// liveReplaySlot waits for a live replay slot; release gives it back, once
// however often it is called.
//
// Each slot given back meanwhile is progress of the waiting commit
// (progressed): the replays ahead of it are finishing. Without it the wait
// counted against the commit's stall deadline, and a commit queued behind
// slow replays was cut at "no progress in replay" and its retry queued
// again at the back (prod 2026-12-11, node-5: main2's three volumes cut
// after 10 minutes of waiting, twice, while other crash commits held both
// slots). Slots that nobody gives back are still no progress.
func liveReplaySlot(ctx context.Context) (release func(), err error) {
	seen := liveReplaysDone.Load()
	tick := time.NewTicker(liveReplayTick)
	defer tick.Stop()
	for {
		select {
		case liveReplays <- struct{}{}:
			var once sync.Once
			return func() {
				once.Do(func() {
					<-liveReplays
					liveReplaysDone.Add(1)
				})
			}, nil
		case <-ctx.Done():
			return nil, fmt.Errorf("waiting for one of the host's %d live replay slots: %w", liveReplayMax, ctx.Err())
		case <-tick.C:
			if n := liveReplaysDone.Load(); n != seen {
				seen = n
				progressed(ctx)
			}
		}
	}
}

// freezeGuest freezes the guest's filesystem for hold. Callers hold freezeMu:
// no other freeze of this volume is in flight, so a freeze the guest still
// holds is one of ours that the host gave up on.
//
// A freeze that fails is always followed by a thaw. A freeze whose answer
// timed out goes on in the guest (its syncfs and FIFREEZE cannot be called
// off) and is then held by nobody until the guest's watchdog, every writer
// stalled and every retry refused "already frozen". The guest serialises
// its freezes and thaws, so the thaw waits there for that freeze to finish
// and then ends it. A guest that answers "already frozen" holds such a
// leftover: it is thawed and, while the caller still waits, frozen again.
//
// That thaw may time out too, and then it can still be queued in the guest,
// where it would end the next freeze while its epoch is switched. So may the
// thaw that ends a commit's or a pause's freeze, and a refreeze (below) would
// keep that freeze for the next commit and answer at once, with the old thaw
// still to come. Until a thaw has answered (thawUnconfirmed), every freeze
// first sends one more and is not sent unless that thaw answers: the guest
// took the queued one first.
//
// A guest with the refreeze op (GuestRefreezer) gets each freeze tagged
// with an id of this call's own. A freeze that runs out of time under a
// sustained writer is still writing back in the guest, and thawing it once
// it lands threw that writeback away (the retry froze and wrote back again,
// and timed out the same way). A refreeze naming that id is sent instead,
// once: it waits in the guest behind that freeze and answers when it has
// frozen, and the commit goes on with it. Only when that fails too, or the
// caller has gone, or the agent does not answer at all (guestAnswers), is
// the guest thawed. The guest keeps only the freeze the refreeze names: one
// it holds from anything else (a pause, an earlier commit, another vold
// process) may have a thaw still queued that this Mount never saw, and is
// refused "already frozen" and thawed as above.
//
// The thaws here are bounded by the caller's deadline, with a floor of
// thawTimeout: a pause's budget is PauseFreezeTimeout, and a thaw
// that waited GuestFreezeTimeout would outlast the stop that asked for it.
// A thaw cut short stays unconfirmed.
func (m *Mount) freezeGuest(ctx context.Context, g Guest, hold time.Duration) error {
	if m.thawUnconfirmed {
		if terr := m.thawAfterFailedFreeze(ctx, g, errors.New("an earlier thaw never answered")); terr != nil {
			return fmt.Errorf("an earlier thaw of this volume may still be queued in the guest: %w", terr)
		}
	}
	// Nothing sent yet, so nothing to thaw.
	if err := ctx.Err(); err != nil {
		return err
	}
	freeze := g.Freeze
	rf, refreeze := g.(GuestRefreezer)
	var id string
	if refreeze = refreeze && m.guestHas(GuestRefreezeCap); refreeze {
		id = newFreezeID()
		freeze = func(ctx context.Context, sb, serial string, hold time.Duration) error {
			return rf.Refreeze(ctx, sb, serial, hold, id)
		}
	}
	t0 := time.Now()
	err := freeze(ctx, m.st.SandboxID, m.device.Serial, hold)
	if err == nil {
		return nil
	}
	if refreeze && isTimeout(err) && ctx.Err() == nil && m.guestAnswers(ctx, g) {
		log.Printf("[vold] %s freeze: no answer in %s (%v); waiting for the guest's write-back to end", m.key(), time.Since(t0).Round(time.Millisecond), err)
		if err = freeze(ctx, m.st.SandboxID, m.device.Serial, hold); err == nil {
			log.Printf("[vold] %s freeze: frozen after %s", m.key(), time.Since(t0).Round(time.Millisecond))
			return nil
		}
	}
	if terr := m.thawAfterFailedFreeze(ctx, g, err); terr != nil || !strings.Contains(err.Error(), "already frozen") || ctx.Err() != nil {
		return err
	}
	log.Printf("[vold] %s freeze: thawed a freeze left from an earlier attempt; freezing again", m.key())
	if err = g.Freeze(ctx, m.st.SandboxID, m.device.Serial, hold); err != nil {
		_ = m.thawAfterFailedFreeze(ctx, g, err)
	}
	return err
}

// thawTimeout bounds the thaw that ends a freeze the host still holds: the
// guest has nothing queued ahead of it. It is also the least a thaw after a
// failed freeze is given, whatever the caller has left.
const thawTimeout = 5 * time.Second

// newFreezeID tags one freezeGuest call's freezes (GuestRefreezer).
func newFreezeID() string { return fmt.Sprintf("%016x", rand.Uint64()) }

// guestAnswers reports whether the guest's agent answers a call that waits
// on no freeze (its caps). A freeze that timed out behind write-back leaves
// the agent answering; one that timed out because the agent is stalled (a
// guest still resuming, starved of CPU) does not, and a refreeze would only
// wait out GuestFreezeTimeout again before the thaw, with freezeMu and
// commitMu held all the while.
func (m *Mount) guestAnswers(ctx context.Context, g Guest) bool {
	cctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	if _, err := g.Caps(cctx, m.st.SandboxID); err != nil {
		log.Printf("[vold] %s freeze: the guest agent does not answer (%v); thawing instead of waiting", m.key(), err)
		return false
	}
	return true
}

// thawTimedOut notes a thaw that ended a freeze and timed out: it may still
// be queued in the guest (see freezeGuest). Callers hold freezeMu.
func (m *Mount) thawTimedOut(err error) {
	if isTimeout(err) {
		m.thawUnconfirmed = true
	}
}

// thawAfterFailedFreeze ends whatever a failed freeze may have left frozen in
// the guest. It waits as long again as the freeze did (in the guest it
// queues behind that freeze's syncfs and FIFREEZE), but no longer than the
// caller has left, with a floor of thawTimeout so a freeze sent just
// before the caller's deadline is still thawed. A thaw that times out sets
// thawUnconfirmed; one that answers clears it. Callers hold freezeMu.
func (m *Mount) thawAfterFailedFreeze(ctx context.Context, g Guest, ferr error) error {
	wait := GuestFreezeTimeout
	if dl, ok := ctx.Deadline(); ok {
		wait = min(wait, max(time.Until(dl), thawTimeout))
	}
	if cutPreempted(ctx) {
		// A cut ahead called off for a pause or a shutdown: what waits for
		// freezeMu is bounded tighter than this thaw would be. One that
		// times out stays unconfirmed, and the next freeze thaws first.
		wait = thawTimeout
	}
	tctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), wait)
	defer cancel()
	t0 := time.Now()
	err := g.Thaw(tctx, m.st.SandboxID, m.device.Serial)
	if err != nil {
		if isTimeout(err) {
			m.thawUnconfirmed = true
		}
		log.Printf("[vold] %s thaw after a failed freeze (%v): %v (the guest watchdog thaws it)", m.key(), ferr, err)
		return err
	}
	m.thawUnconfirmed = false
	if d := time.Since(t0); d > time.Second {
		log.Printf("[vold] %s thawed %s after a failed freeze (%v)", m.key(), d.Round(time.Millisecond), ferr)
	}
	return nil
}

// isTimeout reports whether err is a deadline running out (the guest's
// answer did not come in time), not a refusal.
func isTimeout(err error) bool {
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, os.ErrDeadlineExceeded) {
		return true
	}
	var te interface{ Timeout() bool }
	return errors.As(err, &te) && te.Timeout()
}

// deferCommit decides whether a cadence commit is put off because the guest
// is writing hard: its sync took longer than the policy's budget, or ran out
// of time altogether (timedOut, whatever the budget). A freeze now would
// hold every writer while the filesystem writes back what the sync could not
// keep up with. The data stays in the active epoch and the next
// cadence tries again; after MaxDeferMs of this the commit goes ahead anyway,
// which bounds how much a crash of the host can lose. Callers hold commitMu.
func (m *Mount) deferCommit(o CommitOpts, tSync time.Duration, timedOut bool) bool {
	budget := time.Duration(m.st.Policy.SyncBudgetMs) * time.Millisecond
	// A timed-out sync puts off only a cadence commit: a drive sync diffs
	// from its commit and must hold what the guest wrote up to now.
	if o.explicit() || (timedOut && !o.cadenceCommit()) || (!timedOut && (budget <= 0 || tSync <= budget)) {
		return false
	}
	now := time.Now()
	if m.deferSince.IsZero() {
		m.deferSince = now
	}
	maxDefer := time.Duration(m.st.Policy.MaxDeferMs) * time.Millisecond
	if maxDefer <= 0 {
		maxDefer = 30 * time.Second
	}
	if now.Sub(m.deferSince) >= maxDefer {
		log.Printf("[vold] %s guest still writing hard (sync %s); committed %s late", m.key(), tSync.Round(time.Millisecond), now.Sub(m.deferSince).Round(time.Second))
		return false
	}
	why := fmt.Sprintf("guest writing hard (sync %s > %s)", tSync.Round(time.Millisecond), budget)
	if timedOut {
		why = fmt.Sprintf("guest writing hard (sync timed out after %s)", tSync.Round(time.Millisecond))
	}
	log.Printf("[vold] %s %s; commit put off", m.key(), why)
	why = fmt.Sprintf("%s, put off for %s", why, now.Sub(m.deferSince).Round(time.Second))
	m.putOff.Store(&why)
	return true
}

// driveProbeEvery is how often a drive-log mount's guest is asked to write
// back what it holds in its page cache while the device is clean. A closed
// file nobody fsyncs otherwise reaches the device only through the guest
// kernel's writeback (30 s by default), and nothing commits a clean device.
// The commit it leads to is still paced by the policy's minimum interval.
const driveProbeEvery = 500 * time.Millisecond

// probeGuest asks the guest, off the loop, to write back the mount's dirty
// pages (one probe at a time). What it writes back dirties the device, and
// the guest's flush (or the nudge here) schedules the commit through the
// usual debounce. A guest without the sync op is left to its own writeback.
func (m *Mount) probeGuest() {
	if !m.probing.CompareAndSwap(false, true) {
		return
	}
	go func() {
		defer m.probing.Store(false)
		g := m.d.guest()
		gs, ok := g.(GuestSyncer)
		if !ok {
			return
		}
		ctx, cancel := context.WithTimeout(m.d.ctx, 10*time.Second)
		defer cancel()
		if !m.hasCap(ctx, g) || !m.guestHas(GuestSyncCap) {
			return
		}
		if err := gs.Sync(ctx, m.st.SandboxID, m.device.Serial); err != nil {
			return // the commit's own sync and freeze still run
		}
		if !m.activeClean(true) {
			select {
			case m.flushCh <- struct{}{}:
			default:
			}
		}
	}()
}

// driveMergesInFlight is how many of a drive mount's side commits may wait
// for their merge before its background commits wait too. Three: the
// gateway folds a mount's consecutive commits in one batch into one apply,
// so a few in flight keep a writer's commits off the merge's latency
// without making the batch cost more. Past that, what the guest writes
// while it merges goes into the next commit, so a busy mount's commits grow
// with the merge's pace instead of queueing behind it.
const driveMergesInFlight = 3

// driveLogMergesInFlight is the same bound for a mount on the drive change
// log. Its commits are what put its edits on the log, so pacing them by the
// merge put the merge's latency (seconds, and minutes while a gateway
// restarts or S3 is away) back in front of every edit the log carries. The
// gateway folds a mount's chain of jobs into one apply, so the merge's work
// grows with the paths changed, not with the commits: one merge batch's worth
// may wait before the mount's commits slow to the merge's pace.
const driveLogMergesInFlight = 64

// driveLogFlushGap spaces a drive-log mount's flush commits by how far its
// merges are behind: half a second per side commit still waiting for its
// merge (at least one), at most driveLogFlushGapMax (a merge outage, when
// the jobs pile up, costs an edit at most two seconds more). They no longer stop
// for the merge (driveLogMergesInFlight), and a busy guest flushes all the
// time: committing at every flush doubled the volume's merge jobs, the merge
// fell behind (6.8 s p50 from commit to head on the rig, against 1.5 s), and
// every sync settling against head held the mount's commits longer. Spaced
// by the backlog, a mount's commits keep its edits flowing onto the log
// while the merge keeps up, and slow down with it when it does not.
func (m *Mount) driveLogFlushGap() time.Duration {
	lo, hi := driveLogFlushGapMin, driveLogFlushGapMax
	if ms := m.st.Policy.DriveLogFlushGapMinMs; ms > 0 {
		lo = time.Duration(ms) * time.Millisecond
	}
	if ms := m.st.Policy.DriveLogFlushGapMaxMs; ms > 0 {
		hi = time.Duration(ms) * time.Millisecond
	}
	return min(lo*time.Duration(max(1, len(m.pendingJobs()))), max(hi, lo))
}

const (
	driveLogFlushGapMin = 500 * time.Millisecond
	driveLogFlushGapMax = 2 * time.Second
)

// mergeBehind reports whether a drive mount's background commits wait for
// its merges (see driveMergesInFlight).
func (m *Mount) mergeBehind() bool {
	m.stMu.Lock()
	defer m.stMu.Unlock()
	return m.mergeBehindLocked()
}

// mergeBehindLocked is mergeBehind for a caller that holds stMu.
func (m *Mount) mergeBehindLocked() bool {
	if !m.st.Drive || m.closed.Load() {
		return false
	}
	limit := driveMergesInFlight
	if m.st.Policy.DriveLog {
		limit = driveLogMergesInFlight
	}
	return len(m.st.PendingJobs) >= limit
}

// awaitOldestJob follows the mount's oldest queued side commit until its
// merge lands (one follower at a time, off the loop), then wakes the loop.
func (m *Mount) awaitOldestJob() {
	if !m.awaiting.CompareAndSwap(false, true) {
		return
	}
	jobs := m.pendingJobs()
	if len(jobs) == 0 {
		m.awaiting.Store(false)
		return
	}
	go func() {
		defer m.awaiting.Store(false)
		ctx, cancel := context.WithTimeout(m.d.ctx, 2*time.Minute)
		defer cancel()
		if _, err := m.settleJobs(ctx, CommitResult{}, true, map[string]bool{jobs[0].JobID: true}); err != nil && ctx.Err() == nil {
			log.Printf("[vold] %s merge of %s: %v", m.key(), jobs[0].CommitID, err)
			time.Sleep(time.Second)
		}
		select {
		case m.flushCh <- struct{}{}:
		default:
		}
	}()
}

// guestHas reports whether the guest's cached capabilities include c (after
// hasCap loaded them).
func (m *Mount) guestHas(c string) bool {
	caps := m.caps.Load()
	return caps != nil && slices.Contains(*caps, c)
}

// runCommit is one full commit: drain anything frozen, then take and commit
// a new epoch when the active one has data. A bug the commit trips (a
// guest-written image can reach a lot of code) fails this commit only: the
// epoch stays frozen and retries, and the daemon keeps serving every mount.
func (m *Mount) runCommit(ctx context.Context, o CommitOpts) (res CommitResult, err error) {
	defer faultsAsPanics()()
	m.commitMu.Lock()
	defer m.commitMu.Unlock()
	if m.reopened.Load() {
		return CommitResult{}, ErrClosed
	}
	if m.faulted.Load() {
		return CommitResult{}, errMountFaulted
	}
	m.switchMu.Lock()
	// switched lets go of switchMu once the epoch is taken; relock takes it
	// back for a try that hands an ahead commit back to the usual path.
	// One goroutine: the flag needs no lock.
	switchHeld := true
	switched := func() {
		if switchHeld {
			switchHeld = false
			m.switchMu.Unlock()
		}
	}
	relock := func() {
		if !switchHeld {
			m.switchMu.Lock()
			switchHeld = true
		}
	}
	defer switched()
	defer func() {
		// A panic some other recover already made an error of (the index
		// walk's and the chunk planner's goroutines) counts as this one.
		m.notePanicErr("commit", err)
		if p := recover(); p != nil {
			err = fmt.Errorf("vold: commit of %s failed: panic: %v", m.key(), p)
			m.notePanic("commit", p)
			m.noteFailure(err)
			m.d.alert("vold.commit_panic", err, map[string]string{"mountId": m.st.MountID, "volumeId": m.st.VolumeID})
		}
	}()
	if o.cadenceCommit() && m.held(time.Now()) {
		// The cadence decided before a hold began: it runs after the hold.
		base := m.BaseRef()
		return CommitResult{Outcome: "noop", HeadCommitID: base.CommitID, Ref: &base}, nil
	}
	if o.ahead != nil {
		if res, err, ok := m.commitAhead(ctx, o, switched, relock); ok {
			return res, err
		}
	}
	res, err = m.drainFrozen(ctx)
	var stuck error
	switch {
	case err == nil:
	case unreplayable(err):
		// The oldest epoch is a crash epoch no replay makes clean, with no
		// epoch after it: cut one now, which carries its writes. A frozen
		// cut is one even when the guest wrote nothing since but the
		// freeze's own bookkeeping. A closed mount gets no newer cut once
		// its device is clean: its writes are dropped, loudly.
		if m.closed.Load() && m.activeClean(true) {
			return res, m.unreplayableFinal(err)
		}
		stuck, o.wantFrozen = err, true
	case !treeTooLarge(err) || !o.syncsGuest() && m.activeClean(true):
		return res, err
	default:
		// The oldest epoch holds a tree too large to index, and no newer
		// one to fold it into: take the guest as it is now (it may have
		// shrunk the tree), which drainFrozen then folds that epoch into.
		stuck = err
	}
	// A background commit looks at the active epoch as it stands. An explicit
	// one, and a drive sync's, must not: whatever the guest wrote may still
	// sit in its page cache, and only the guest sync or the freeze inside
	// freezeSwitch writes it back.
	// A clean device may still owe a removed copy (carrierWanted): only a
	// guest sync or freeze can say it is clean as of now.
	if !o.syncsGuest() && !o.wantFrozen && m.activeClean(true) && !m.carrierWanted(time.Now().UnixNano()) {
		return res, stuck
	}
	t0 := time.Now()
	enterStage(ctx, "freeze")
	if !o.cadenceCommit() && !o.NoFreeze && !o.Unmounted && !m.closed.Load() {
		// A cadence commit never runs under a hold; this one (a sync's, an
		// API call's) does, so it lets a change-log step in progress end
		// before it freezes the guest.
		m.awaitCopySteps(ctx)
	}
	m.cleanCut.Store(0)
	e, pause, err := m.freezeSwitch(ctx, o)
	// The guest is thawed and new writes (and copy records) belong to the
	// next epoch: a stream step's hold need not wait for this commit's
	// upload (HoldFor).
	switched()
	if err != nil {
		m.noteFailure(err)
		return res, err
	}
	if stuck != nil {
		if e != nil {
			e.pause = pause
			res, err = m.drainFrozen(ctx)
		} else {
			err = stuck
		}
		return res, m.unreplayableFinal(err)
	}
	// The epoch taken now is this try's answer to its waiters: its commit
	// can end their commands at the head CAS (commitFinish).
	var fin *commitFinish
	if len(o.commandIDs) > 0 {
		fin = &commitFinish{ids: o.commandIDs, t0: t0}
	}
	if e != nil {
		e.pause = pause
		res, err = m.commitUploading(ctx, e, fin)
		if err != nil {
			return res, m.unreplayableFinal(err)
		}
	} else if cut := m.cleanCut.Load(); m.carrierWanted(cut) {
		// Nothing new on the device, and a copy placed before it was
		// synced is still unsettled: a commit of the base alone carries
		// its removal (or settles it, when the guest still has it).
		e = &epoch{id: -1, bm: &epochBitmap{}, commitID: NewID("vc"), cut: cut, carrier: true}
		if res, err = m.commitEpochFinish(ctx, e, fin); err != nil {
			return res, err
		}
	}
	// A caller that waits for the merge (Commit) waits for every side commit
	// of this mount up to this one, not only its own: a background commit
	// may have queued one moments ago (or before a daemon restart), and a
	// pull that opened head before that merge landed would hide the mount's
	// own writes. It waits outside commitMu.
	if err == nil && e != nil && len(res.Finished) == 0 {
		// A finished result keeps the duration the control plane recorded.
		res.DurationMs = time.Since(t0).Milliseconds()
	}
	return res, err
}

// lazyIntentAfter and lazyIntentBlocks: under policy.inlineMeta a commit opens
// its intent only when it runs this long or is this large. An upload needs no
// intent to be safe from the sweep (a PUT or a dedup claim leaves the
// object's LastModified within 24 h, and the sweep only takes objects older
// than 48 h); the intent is what makes a long or large commit visible to the
// stored-bytes accounting and the operators while it runs.
const (
	lazyIntentAfter  = 30 * time.Second
	lazyIntentBlocks = 256
)

// commitIntent opens a commit's intent at most once, in the background.
type commitIntent struct {
	once    sync.Once
	started atomic.Bool
	done    chan struct{}
	in      Intent
	err     error
	// final is called with an answer that ends the commit for good
	// (finalAnswer), from the first BeginIntent or a renewal.
	final func(error)
	// submitting: the head CAS is in flight and may already have landed.
	// A renewal's answer no longer ends the try; SubmitCommit's own answer
	// says what became of it.
	submitting atomic.Bool
}

// finalAnswer reports a control plane answer to a commit's intent that no
// retry of the commit changes: the volume was deleted (404
// volume_not_found) or this mount generation is no longer the writer (409
// mount_fenced). These are the two final refusals beginIntent's route sends
// (apps/api hostApi.ts hostBeginIntent); a mount that only ended
// (mount_ended, the drive log's answer) still commits what it holds.
func finalAnswer(err error) bool {
	return err != nil && (volumeGone(err) || mountFenced(err))
}

func (ci *commitIntent) answered(err error) {
	if ci.final != nil && finalAnswer(err) && !ci.submitting.Load() {
		ci.final(err)
	}
}

func (ci *commitIntent) begin(ctx context.Context, cp CPClient, r IntentReq) {
	ci.once.Do(func() {
		ci.started.Store(true)
		go func() {
			defer close(ci.done)
			ci.in, ci.err = cp.BeginIntent(ctx, r)
			ci.answered(ci.err)
		}()
	})
}

// wait returns the intent id, "" when none was opened.
func (ci *commitIntent) wait() (string, error) {
	if !ci.started.Load() {
		// Nothing can start it any more once the caller stopped the timer,
		// except a begin racing with this check: once.Do makes that wait.
		ci.once.Do(func() { close(ci.done) })
	}
	<-ci.done
	return ci.in.IntentID, ci.err
}

// keep renews the intent while the commit runs, once half of what is left of
// its lease has passed: re-opening the same commit's intent renews it
// (beginIntent in the control plane). A try can outlast a lease configured
// shorter than commitCap. The returned func stops it.
func (ci *commitIntent) keep(ctx context.Context, cp CPClient, r IntentReq) func() {
	stop, floor := make(chan struct{}), intentRenewFloor
	go func() {
		select {
		case <-ci.done:
		case <-stop:
			return
		case <-ctx.Done():
			return
		}
		if ci.err != nil || ci.in.IntentID == "" {
			return
		}
		lease := ci.in.LeaseExpiresAt
		for {
			exp, err := time.Parse(time.RFC3339Nano, lease)
			if err != nil {
				return
			}
			t := time.NewTimer(max(time.Until(exp)/2, floor))
			select {
			case <-stop:
				t.Stop()
				return
			case <-ctx.Done():
				t.Stop()
				return
			case <-t.C:
			}
			in, err := cp.BeginIntent(ctx, r)
			if err != nil {
				log.Printf("[vold] commit %s: renew intent: %v", r.CommitID, err)
				if finalAnswer(err) {
					ci.answered(err)
					return
				}
				continue
			}
			if in.LeaseExpiresAt == lease {
				return // no longer active (submitted or abandoned): nothing renews it
			}
			lease = in.LeaseExpiresAt
		}
	}()
	return sync.OnceFunc(func() { close(stop) })
}

// intentRenewFloor spaces intent renewals (and their retries) at least this far apart.
var intentRenewFloor = 30 * time.Second

// A try's intent and submit that fail transiently are sent again in place:
// by then the try has composed, indexed and stored everything, and failing
// it over one 503 of a busy or redeploying control plane made the next try
// do all of that again. Both calls are idempotent on the commit id (the
// intent renews; a commit already recorded answers as it did).
//
// The waits start at cpRetryFirst and double to cpRetryMax, jittered; the
// wait the control plane asked for is a floor under them, never a
// replacement, so a shedding control plane sees each mount slow down. The
// schedule belongs to the commit, not the try: a later try of the same
// commit id picks it up where the last one left it, and the retries end
// cpRetryBudget after the commit's first transient failure. A commit still
// failing past that sends each call once per try, at the loop's backoff.
//
// commitMu stays held meanwhile, and a round trip is no progress to
// commitStall, so the budget is what bounds that hold: a retried call runs
// under the budget's deadline too. A try someone waits on (a stop's flush,
// an explicit or final commit) retries for cpRetryWaitBudget at most, and a
// background try's retries end as soon as someone waits for commitMu or for
// the loop (yieldRetries), its context ends or the mount's loop stops.
// (Variables for tests.)
var (
	cpRetryFirst      = 2 * time.Second
	cpRetryMax        = 15 * time.Second
	cpRetryBudget     = 2 * time.Minute
	cpRetryWaitBudget = 10 * time.Second
)

// cpTransient reports a failed control plane call that may succeed sent
// again: no answer (a network error, the client's timeout), or 502, 503,
// 504 or 429 whatever the code (overloaded, unavailable, shutting_down,
// merge_pending). Any other answer is final: a 4xx (volume_not_found,
// mount_fenced, index_required, a refusal) or a 500. So is a bare context
// error: the call never left, the try's own context having ended.
func cpTransient(err error) bool {
	switch httpStatus(err) {
	case http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout, http.StatusTooManyRequests:
		return true
	case 0:
		var ue *url.Error
		if errors.As(err, &ue) {
			return true
		}
		var ne net.Error
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
			return false
		}
		return errors.As(err, &ne) || errors.Is(err, io.ErrUnexpectedEOF)
	}
	return false
}

// lookupLanded reads what the control plane recorded for a commit id an
// earlier try may have landed: nil when it recorded none.
//
// WHY. A try writes the commit's index.bin before it submits, at a key named
// by the commit id alone, and a retry of a commit the control plane already
// took is answered from its row (submitCommit's prior path), the row keeping
// the sha the first try sent. A retry by another host-agent build (vold
// handed over mid-commit on a host roll) indexes the same image into other
// bytes (folder vids), and its index.bin over the recorded one failed every
// later load of the commit with "index.bin sha mismatch", and every merge
// based on it, for good. Now such a retry keeps the recorded index and
// writes none of its own (commitEpochFinish, keepRecorded).
//
// A control plane that cannot answer (no such route yet, a refusal) leaves
// the try as it was before; one that may answer later fails the try.
func (m *Mount) lookupLanded(ctx context.Context, st mountState, commitID string) (*CommitRef, error) {
	lc, ok := m.d.cfg.CP.(CommitLookupCP)
	if !ok {
		return nil, nil
	}
	lctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	ref, err := lc.LookupCommit(lctx, st.VolumeID, st.MountID, commitID, false)
	if err == nil {
		return ref, nil
	}
	if cpCannotLookUp(err) {
		log.Printf("[vold] %s commit %s: the control plane cannot look it up (%v); trying it as before", m.key(), commitID, err)
		return nil, nil
	}
	return nil, fmt.Errorf("look up commit %s: %w", commitID, err)
}

// cpCannotLookUp: a lookup the control plane answered for good without a
// commit (a build without the route, a refusal); the submit decides.
func cpCannotLookUp(err error) bool {
	switch httpStatus(err) {
	case http.StatusBadRequest, http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusMethodNotAllowed:
		return true
	}
	return false
}

// refreshBaseIndex takes the base commit's recorded index sha when the one
// the mount holds no longer loads: the lookup (verify) has the control plane
// repair the commit's row to the index.bin it stores first
// (vol/indexRepair.ts), and every try would otherwise fail on the base index. Only the index sha of the same image is
// taken; the next try deltas from it.
func (m *Mount) refreshBaseIndex(ctx context.Context, st mountState, idxErr error) {
	if idxErr == nil || st.BaseRef.IndexSha == "" || st.BaseRef.CommitID == "" || !strings.Contains(idxErr.Error(), "index.bin sha mismatch") {
		return
	}
	lc, ok := m.d.cfg.CP.(CommitLookupCP)
	if !ok {
		return
	}
	lctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	ref, err := lc.LookupCommit(lctx, st.VolumeID, st.MountID, st.BaseRef.CommitID, true)
	if err != nil || ref == nil || ref.ImageSha != st.BaseRef.ImageSha || ref.IndexSha == "" || ref.IndexSha == st.BaseRef.IndexSha {
		return
	}
	m.stMu.Lock()
	defer m.stMu.Unlock()
	if m.st.BaseRef.CommitID != st.BaseRef.CommitID || m.st.BaseRef.IndexSha != st.BaseRef.IndexSha {
		return
	}
	log.Printf("[vold] %s base %s: index %s no longer loads; the control plane records %s, the next try deltas from it", m.key(), st.BaseRef.CommitID, st.BaseRef.IndexSha, ref.IndexSha)
	m.st.BaseRef.IndexSha = ref.IndexSha
	_ = m.saveStateLocked()
}

// cpRetryAfter is the wait a failed call's answer asked for, or 0.
func cpRetryAfter(err error) time.Duration {
	var r interface{ RetryAfter() time.Duration }
	if errors.As(err, &r) {
		return r.RetryAfter()
	}
	return 0
}

type retryScopeKey struct{}

// retryScope is what a try's control plane retries end with (cpRetry).
type retryScope struct {
	stop   <-chan struct{} // the mount's loop stopping; nil outside the loop
	waited bool            // someone waits on this try: cpRetryWaitBudget
	yield  bool            // a background try: its retries end for a waiter
}

func withRetryScope(ctx context.Context, s retryScope) context.Context {
	return context.WithValue(ctx, retryScopeKey{}, s)
}

// cpRetryState is the retry schedule of the newest commit id that needed
// one, kept across its tries. Under commitMu.
type cpRetryState struct {
	commitID string
	first    time.Time     // the commit's first transient failure
	wait     time.Duration // the next wait, before jitter
}

// yieldRetries ends a background try's control plane retries for a caller
// about to wait on it; the caller calls the result once done waiting.
func (m *Mount) yieldRetries() func() {
	m.retryYield.Add(1)
	select {
	case m.retryKick() <- struct{}{}:
	default:
	}
	return func() { m.retryYield.Add(-1) }
}

func (m *Mount) retryKick() chan struct{} {
	m.retryKickOnce.Do(func() { m.retryKickCh = make(chan struct{}, 1) })
	return m.retryKickCh
}

// lockCommit takes commitMu, or gives up when ctx ends first.
func (m *Mount) lockCommit(ctx context.Context) error {
	if m.commitMu.TryLock() {
		return nil
	}
	t := time.NewTicker(10 * time.Millisecond)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-t.C:
			if m.commitMu.TryLock() {
				return nil
			}
		}
	}
}

// cpRetry sends one try's control plane calls again (see cpRetryBudget).
// One goroutine uses it: the try's, under commitMu.
type cpRetry struct {
	m        *Mount
	commitID string
	scope    retryScope
	first    time.Time // this try's first transient failure
	retries  int
}

func (m *Mount) newCPRetry(ctx context.Context, commitID string) *cpRetry {
	scope, _ := ctx.Value(retryScopeKey{}).(retryScope)
	return &cpRetry{m: m, commitID: commitID, scope: scope}
}

// landed forgets the commit's schedule once the control plane took it.
func (r *cpRetry) landed() {
	if r.m.cpRetry.commitID == r.commitID {
		r.m.cpRetry = cpRetryState{}
	}
	if r.retries > 0 {
		log.Printf("[vold] %s commit %s: the control plane answered after %d retries in %s", r.m.key(), r.commitID, r.retries, time.Since(r.first).Round(time.Millisecond))
	}
}

// do sends fn again while err, its last failure, is transient and the
// budget lasts, and returns its last error: the control plane's last
// answer, so the loop's handling of a final one is unchanged.
func (r *cpRetry) do(ctx context.Context, what string, err error, fn func(context.Context) error) error {
	var kick chan struct{}
	if r.scope.yield {
		kick = r.m.retryKick()
	}
	key := r.m.key()
	for err != nil && cpTransient(err) && ctx.Err() == nil {
		now := time.Now()
		s := &r.m.cpRetry
		if s.commitID != r.commitID {
			*s = cpRetryState{commitID: r.commitID}
		}
		if s.first.IsZero() {
			s.first, s.wait = now, cpRetryFirst
		}
		if r.first.IsZero() {
			r.first = now
		}
		end := s.first.Add(cpRetryBudget)
		if r.scope.waited {
			end = minTime(end, r.first.Add(cpRetryWaitBudget))
		}
		if d, ok := ctx.Deadline(); ok {
			end = minTime(end, d)
		}
		pause := s.wait/2 + rand.N(s.wait/2+1)
		if a := cpRetryAfter(err); a > 0 {
			pause = max(pause, a+rand.N(a/4+1))
		}
		pause = min(pause, cpRetryMax)
		s.wait = min(2*s.wait, cpRetryMax)
		if r.scope.yield && r.m.retryYield.Load() > 0 {
			log.Printf("[vold] %s commit %s: %s: %v; not retried, a caller waits", key, r.commitID, what, err)
			return err
		}
		if now.Add(pause).After(end) {
			log.Printf("[vold] %s commit %s: %s: %v; giving up after %d retries (%s since the commit's first failure)", key, r.commitID, what, err, r.retries, now.Sub(s.first).Round(time.Millisecond))
			return err
		}
		r.retries++
		log.Printf("[vold] %s commit %s: %s: %v; retry %d in %s", key, r.commitID, what, err, r.retries, pause.Round(time.Millisecond))
		t := time.NewTimer(pause)
	wait:
		for {
			select {
			case <-ctx.Done():
				t.Stop()
				return err
			case <-r.scope.stop:
				t.Stop()
				return err
			case <-kick:
				if r.m.retryYield.Load() > 0 {
					t.Stop()
					log.Printf("[vold] %s commit %s: %s: retry %d dropped, a caller waits", key, r.commitID, what, r.retries)
					return err
				}
			case <-t.C:
				break wait
			}
		}
		cctx, cancel := context.WithDeadline(ctx, end)
		err = fn(cctx)
		cancel()
	}
	return err
}

func minTime(a, b time.Time) time.Time {
	if b.Before(a) {
		return b
	}
	return a
}

// A commit try ends once it stops making progress, not at a fixed time: a
// large format 2 commit behind a slow catalog needed more than the flat 10
// minutes it was given, failed at the same point on every try and started
// over. Progress is work done: an S3 request answered (Config.Progress), a
// block composed or uploaded (parallel), or a unit of local commit work the
// writer and indexer report through the same hook (a segment of the chunk
// plan laid out, a batch of chunks resolved, a directory diffed or listed,
// an index page built). A retry whose chunks an earlier try stored plans
// them without one S3 request, as a warm index rescan reads none; each used
// to count as stuck. A control plane round trip is not progress, so a try
// stuck on one still ends at commitStall, as does one behind a wedged
// pt-volfs or image read: only completed units count.
//
// commitCap bounds a try that keeps progressing. Nothing that waits for a
// commit counted on the old 10 minutes: every caller of Commit and Flush
// waits under a deadline of its own (90 s for a stop's final commit, the
// request's for a detach, a sync, a pull or an API commit) and, past it,
// leaves the mount unflushed with the loop retrying. What does wait out the
// try in flight is commitMu (a hold, a pause's flush, a side commit's
// resubmit, a discarding close), and only while that try progresses: a
// stuck one still frees them at commitStall. The intent lease (2 h unless
// configured) outlasts the cap, and keep renews a shorter one.
//
// commitCap also bounds how long a try trusts a pack it claimed: a pack is
// taken as live for up to volimg.PackTrustedFor after S3 last touched it,
// and the head CAS lands up to commitCap later. The sweep keeps a dropped
// pack in its trash for at least gcTrashFloor, so the sum must stay below
// it (TestCommitCapKeepsTheGCMargin): a longer cap needs the claim
// refreshed first. The chunk journal outlives a process, and is safe only
// because a new process's store has claimed nothing: its first claim of
// each pack asks S3 again (chunkjournal.go).
var (
	commitStall = 10 * time.Minute
	commitCap   = 90 * time.Minute
)

// gcTrashFloor is the least time the control plane's sweep keeps a pack in
// trash before deleting it (VOL_GC_TRASH_HOURS, floored at 48).
const gcTrashFloor = 48 * time.Hour

var (
	errCommitStalled = errors.New("vold: commit stalled")
	errCommitCap     = errors.New("vold: commit ran out of time")
)

type progressKey struct{}

// progressed reports progress to the commit deadline under ctx, if any.
func progressed(ctx context.Context) {
	if fn, ok := ctx.Value(progressKey{}).(func()); ok {
		fn()
	}
}

type stageKey struct{}

// enterStage records the stage a commit try's own line of work is in from
// now on (freeze, replay, compose, index, chunks, upload, submit), so a
// stall names where it stopped, not where it last progressed.
func enterStage(ctx context.Context, name string) {
	if p, ok := ctx.Value(stageKey{}).(*atomic.Pointer[string]); ok {
		p.Store(&name)
	}
}

// commitCtx is one commit try's context: cancelled with errCommitStalled
// once commitStall passes without progress, and with errCommitCap at
// commitCap. The returned func releases it.
func (d *Daemon) commitCtx(parent context.Context) (context.Context, func()) {
	stall, limit := commitStall, commitCap
	ctx, cancel := context.WithCancelCause(parent)
	ctx, cancelCap := context.WithTimeoutCause(ctx, limit, fmt.Errorf("%w: still running after %s", errCommitCap, limit))
	var last atomic.Int64
	last.Store(monoclock.Now())
	note := func() { last.Store(monoclock.Now()) }
	ctx = context.WithValue(ctx, progressKey{}, note)
	var stage atomic.Pointer[string]
	ctx = context.WithValue(ctx, stageKey{}, &stage)
	if d.cfg.Progress != nil {
		ctx = d.cfg.Progress(ctx, note)
	}
	stop := make(chan struct{})
	go func() {
		t := time.NewTimer(stall)
		defer t.Stop()
		for {
			select {
			case <-stop:
				return
			case <-ctx.Done():
				return
			case <-t.C:
			}
			idle := monoclock.Since(last.Load())
			if idle >= stall {
				where := "commit"
				if s := stage.Load(); s != nil {
					where = *s
				}
				cancel(fmt.Errorf("%w: no progress in %s for %s", errCommitStalled, where, stall))
				return
			}
			t.Reset(stall - idle)
		}
	}()
	return ctx, func() {
		close(stop)
		cancelCap()
		cancel(nil)
	}
}

// commitCause names why a failed try's context ended, when its deadline
// ended it: the retry line then says whether the commit stalled or ran out
// of time, not just "context canceled".
func commitCause(ctx context.Context, err error) error {
	cause := context.Cause(ctx)
	if err == nil || cause == nil || errors.Is(err, cause) ||
		!errors.Is(cause, errCommitStalled) && !errors.Is(cause, errCommitCap) {
		return err
	}
	return fmt.Errorf("%w (%w)", err, cause)
}

// commitEpoch uploads one frozen epoch and swaps the head. Retrying it after
// a failure repeats the same work under the same commit id.
func (m *Mount) commitEpoch(ctx context.Context, e *epoch) (CommitResult, error) {
	return m.commitEpochFinish(ctx, e, nil)
}

// commitEpochFinish is commitEpoch sending fin's commands with the submit
// (CommitReq.Command). The result each is finished with is the one this
// returns when the commit lands on the head: fast, this commit as head, the
// duration up to the submit.
func (m *Mount) commitEpochFinish(ctx context.Context, e *epoch, fin *commitFinish) (CommitResult, error) {
	t0 := time.Now()
	// In flight until the last of its bookkeeping (LastCommitAt, lastErr)
	// is done: deferred first, it runs last (unsavedWhy relies on it).
	m.commitSince.Store(monoclock.FromTime(t0))
	defer m.commitSince.Store(0)
	res := CommitResult{CommitID: e.commitID, Overwritten: []Overwrite{}, Skipped: []Overwrite{}}
	// Every try is in the daemon's in-flight set, whoever runs it (the loop,
	// a stop's flush): a handoff waits for it, or cuts it before its submit
	// (handoff.go).
	try, ok := m.d.beginTry()
	if !ok {
		return res, ErrHandingOff
	}
	defer m.d.endTry(try)
	st := m.snapshotState()
	m.setEpochState(e.id, epUploading)
	// A final answer to the intent (finalAnswer) ends the try at once: the
	// wave it would otherwise finish first (compose, index, every block and
	// chunk) can never land, and on a large mount it is what the try spends
	// its memory and time on. The loop acts on the answer (retires a closed
	// mount, stops committing an open one).
	ctx, abort := context.WithCancelCause(ctx)
	defer abort(nil)
	try.setCancel(abort)
	fail := func(err error) (CommitResult, error) {
		if c := context.Cause(ctx); finalAnswer(c) && !finalAnswer(err) {
			err = fmt.Errorf("%w (control plane: %w)", err, c)
		}
		m.setEpochState(e.id, epFrozen)
		m.noteFailure(err)
		return res, err
	}
	if e.bm.empty() && !e.carrier {
		e.landed.Store(true)
		m.mergeDown(e, m.ls.Load().base)
		_ = m.saveState()
		res.Outcome, res.HeadCommitID, res.Ref = "noop", st.BaseCommitID, ptr(st.BaseRef)
		if m.closed.Load() {
			// An empty epoch can be the last one a closed mount holds: an
			// earlier landing reported it unflushed, and nothing lands after
			// this one to say it is done.
			go m.reportClosed()
		}
		return res, nil
	}
	cp := m.d.cfg.CP
	if cp == nil || m.d.cfg.Store == nil || m.d.cfg.Objects == nil {
		return fail(ErrStoreDisabled)
	}
	// A peer mount records which epoch this commit id is cut from before
	// the commit can land, so a replay after a host loss always finds the
	// head among its own commits (flushchain.go).
	if err := m.putCommitMarker(ctx, e); err != nil {
		return fail(err)
	}
	// The records as the epoch was taken, on every attempt: a commit that
	// failed (the control plane away, S3 down) is retried with its image
	// unchanged while syncs and the change log go on placing newer copies.
	// Records read now matched none of the older copies the image holds
	// (each read as the mount's own write, sent to the log and merged as a
	// conflict with the writer), and settled the newer copies' records
	// against an image without them (the next commit took those for its
	// own, too).
	var adoptSent []AdoptEntry
	if e.adoptTaken {
		adoptSent = slices.Clone(e.adopt)
	} else {
		adoptSent = m.adoptSnapshot()
	}
	for i := range adoptSent {
		// A copy placed after the image was taken may not be in it yet: it
		// decides nothing about a removal here.
		if !adoptSent[i].removable(e.cut) || st.SubPath != "" {
			adoptSent[i].PlacedAt = 0
		}
	}
	// A commit id an earlier try may have landed is looked up before this
	// try writes the commit's files (lookupLanded).
	var recorded *CommitRef
	retried := e.tried.Swap(true)
	if retried && !e.carrier {
		r, err := m.lookupLanded(ctx, st, e.commitID)
		if err != nil {
			return fail(err)
		}
		recorded = r
	}
	metaCP, _ := cp.(MetaCP)
	// The inline commit: metadata rides in the head CAS instead of an S3
	// wave of its own, and the intent is lazy.
	inline := st.Policy.InlineMeta && metaCP != nil
	intent := &commitIntent{done: make(chan struct{}), final: func(err error) {
		log.Printf("[vold] %s commit %s: the control plane's answer is final, ending the try: %v", m.key(), e.commitID, err)
		abort(err)
	}}
	intentReq := IntentReq{VolumeID: st.VolumeID, MountID: st.MountID, CommitID: e.commitID, BaseCommitID: st.BaseCommitID, Generation: st.Generation}
	if !inline && !e.carrier {
		// The intent is taken while the blocks hash and upload; only the
		// head CAS waits for it. A carrier uploads no block, and may end
		// up committing nothing: its intent is lazy.
		intent.begin(ctx, cp, intentReq)
	} else {
		lazy := time.AfterFunc(lazyIntentAfter, func() { intent.begin(ctx, cp, intentReq) })
		defer lazy.Stop()
	}
	defer intent.keep(ctx, cp, intentReq)()
	failIntent := func(err error) (CommitResult, error) {
		if errors.Is(err, fs.ErrNotExist) {
			// The base's files are in neither S3 nor the control plane: the
			// volume was deleted and purged. The local failure alone never
			// reached the control plane, so the loop never heard the volume
			// was gone and retried (and paged) for good. The intent asks.
			intent.begin(ctx, cp, intentReq)
		}
		if _, ierr := intent.wait(); ierr != nil && (volumeGone(ierr) || mountFenced(ierr)) {
			// The control plane's answer is final; the loop acts on it.
			err = fmt.Errorf("%w (control plane: %w)", err, ierr)
		}
		return fail(err)
	}
	m.d.commitUploads.Add(1)
	uploading := true
	defer func() {
		if uploading {
			m.d.commitUploads.Add(-1)
		}
	}()
	base := m.ls.Load().base
	m.replays.lastCrash.Store(e.crash)
	if e.crash && e.rp() == nil && m.d.cfg.Journal != nil {
		enterStage(ctx, "replay")
		tr := replayTimes{start: time.Now(), cold: m.coldReads.Load()}
		// The brake leaves this stage out of the age it judges: slowing
		// the guest's writes cannot shorten it (fixedcost.go).
		m.fixed.begin(monoclock.Now())
		defer func() { m.fixed.end(monoclock.Now()) }() // a replay that failed
		// The replay becomes part of the base once this commit lands. A VM
		// that is down reads none of it; a running guest's (e.live) is kept
		// off its device by shieldReplay.
		release := func() {}
		if e.live.Load() {
			// A host whose guests all stall at once must not run a replay
			// (pt-volfs) for every mount together. The slot is given back
			// once the replay is settled, below: held through the rest of
			// this commit (compose, index, upload, the head CAS), two slow
			// commits kept every other crash commit on the host waiting.
			r, werr := liveReplaySlot(ctx)
			if werr != nil {
				return failIntent(fmt.Errorf("journal replay: %w", werr))
			}
			release = r
			defer r()
		}
		tr.slot = time.Since(tr.start)
		// The epoch as the guest wrote it, without any replay.
		pin := &layerSet{frozen: []*epoch{e}, base: base}
		pv := view{ls: pin, br: commitReader{m}}
		sc, serr := NewScratch(pv, replayPath(m.dir, e.id), MaxReplayBytes)
		if serr != nil {
			return failIntent(fmt.Errorf("journal replay: %w", serr))
		}
		// From the mark of the image this commit is cut over, when there is
		// one (replaymark.go): only the transactions since the last replay.
		var out *volimg.ReplayOutcome
		var from *volimg.JournalMark
		rerr := safely(func() error {
			jm, ok := m.d.cfg.Journal.(JournalMarker)
			if !ok {
				return m.d.cfg.Journal.Replay(ctx, sc, m.d.cfg.Helper)
			}
			from = m.loadReplayMark(st.BaseRef.ImageSha)
			var err error
			out, err = jm.ReplayFrom(ctx, sc, m.d.cfg.Helper, from)
			return err
		})
		if rerr != nil {
			sc.Remove()
			return failIntent(m.replayFailed(e, rerr))
		}
		tr.helper = time.Since(tr.start) - tr.slot
		rewrote, carried := sc.Len(), 0
		e.mark = nil
		if out != nil {
			if out.FromMark && len(out.Eligible) > 0 {
				n, cerr := m.layCarry(ctx, e, sc, base, out.Eligible)
				if cerr != nil {
					sc.Remove()
					return failIntent(fmt.Errorf("journal replay: lay back the carried blocks: %w", cerr))
				}
				carried = n
			}
			e.mark = out.Next
		}
		tSettle := time.Now()
		shielded, dropped, serr := m.settleReplay(ctx, e, sc, pv, e.live.Load())
		if serr != nil {
			sc.Remove()
			return failIntent(fmt.Errorf("journal replay: %w", serr))
		}
		tr.shield = time.Since(tSettle)
		tr.cold = m.coldReads.Load() - tr.cold
		m.fixed.end(monoclock.Now())
		m.replays.note(tr.slot + tr.helper + tr.shield)
		release()
		how := "the whole log"
		if out != nil && out.FromMark {
			how = fmt.Sprintf("from the mark (transactions %d-%d, %d carried blocks still in the log, %d laid back)", from.Seq, out.EndSeq, len(out.Eligible), carried)
		}
		log.Printf("[vold] %s commit %s: journal replay of %s rewrote %d units in %s; %d unchanged, %d kept off the running guest's device (%s)",
			m.key(), e.commitID, how, rewrote, tr.helper.Round(time.Millisecond), dropped, shielded, tr.text(sc.ReplayStats()))
		if sc.Len() == 0 {
			sc.Remove()
		} else {
			for _, u := range sc.Units() {
				e.bm.touch(u / unitsPerBlock)
			}
			e.replay.Store(sc)
		}
	}
	tReplay := time.Since(t0)
	dirty := e.bm.dirtyBlocks()
	if inline && len(dirty) > lazyIntentBlocks {
		intent.begin(ctx, cp, intentReq)
	}
	if len(dirty) >= 16 {
		log.Printf("[vold] %s commit %s: uploading %d dirty blocks", m.key(), e.commitID, len(dirty))
	}
	stats := CommitStats{DirtyBlocks: len(dirty), PauseMs: e.pause.Milliseconds(), CrashConsistent: e.crash}
	// Format 2: the changed blocks go up as recipes of chunks, once the
	// index has named the changed files (below). No write-behind reuse
	// (it stores whole blocks). With fast ack the write goes behind the ack
	// instead (behindOK, chunkbehind.go); the whole-block fast ack of format
	// 1 stays off for it.
	chunked := st.Policy.Format >= FormatChunked && m.d.cfg.Chunks != nil
	fastAck := st.Policy.FastAck && st.Policy.L2 && m.d.l2Writable() && !chunked
	// Format 2 with fast ack: acknowledged once the changed blocks are on L1
	// and the L2, the chunk write behind the ack (chunkbehind.go).
	behindOK := m.behindEligible(st.Policy, chunked) && !e.carrier
	org := st.OrgID
	// One hold of the host's commit memory for the try: what the index
	// build keeps past its walk and what the chunk write plans stay charged
	// until the wave ends, so the large commits of every mount (and the
	// frozen ones recovery resumes together) take the pool in turn
	// (ErrWalkBusy, retried) instead of all at once. It is taken before
	// compose: a try the pool cannot hold (its blocks' chunk plan, or what
	// its last try needed) is refused before it reads anything.
	if e.holdSince.IsZero() {
		e.holdSince = t0
	}
	hreq := HoldReq{Since: e.holdSince, Need: e.holdNeed}
	if chunked {
		hreq.Blocks = len(dirty)
	}
	hctx, release, herr := m.d.hold(ctx, hreq)
	if herr != nil {
		return failIntent(herr)
	}
	var journal *chunkJournal
	releaseHold := func() {
		if journal != nil {
			journal.unload()
		}
		e.holdNeed = max(e.holdNeed, release())
	}
	defer releaseHold()
	if chunked {
		// Nothing from a journal is materialized before this try has a hold.
		// A pending epoch keeps its records on disk, not an unpooled index.
		journal = m.journal(e)
		j := journal
		j.memory = func(n int64) error {
			if m.d.cfg.JournalMemory != nil {
				return m.d.cfg.JournalMemory(hctx, n)
			}
			return nil
		}
		if err := j.load(); err != nil {
			return failIntent(err)
		}
	}

	// 1. Compose and hash every dirty block locally (into L1), and 2. store
	// each one as soon as it is hashed: the PUTs (the commit's floor, at the
	// host's PUT ceiling) start with the first block composed, not after the
	// last, so the compose of a large commit hides behind its upload. A
	// block the write-behind already stored, and not written since, is
	// taken as is. Format 2 and 3 store theirs after the index instead
	// (writeChunked). The blocks, the map and the index go out at the same
	// time: the commit is invisible until the head CAS below, so their order
	// is free.
	enterStage(ctx, "compose")
	// The map segments of the dirty blocks are loaded first; the others stay
	// as their image names them (lazymap.go).
	if err := base.ReadyBlocks(ctx, dirty); err != nil {
		return failIntent(err)
	}
	newMap := base.Clone()
	reused := make([]bool, len(dirty))
	var nReused atomic.Int64
	keep := m.composeKeep(e, dirty, chunked)
	var uploaded atomic.Int64
	fa := &fastAckSet{}
	if fastAck {
		// A format 1 fast ack pins its blocks on L1 until their PUTs land:
		// under the same unsaved bounds as a format 2 commit behind its ack
		// (the data disk's free space included), or a long S3 outage fills
		// the disk every mount of the host writes to. What does not fit is
		// stored before the ack. Each block takes its room as it is asked
		// to pin (none for a reused or duplicate block) and gives it back
		// if it goes to S3 instead; the pinned ones' is held until
		// trackFastAck (deferred below, so it runs first) counts them, or
		// the try gave up.
		fa.m = m
		defer fa.releaseRoom()
		defer func() {
			if n := fa.noRoom.Load(); n > 0 {
				mountMax, hostMax := m.d.behindBounds()
				log.Printf("[vold] %s commit %s: %d blocks found no room to be fast-acked (unsaved: mount %d of %d MiB, host %d of %d MiB); they were stored before the ack",
					m.key(), e.commitID, n, (m.behind.bytes.Load()+m.faUnsaved.Load())>>20, mountMax>>20, m.d.behindUsed()>>20, hostMax>>20)
			}
		}()
	}
	indexSha := st.BaseRef.IndexSha
	var logical, files int64
	var wg sync.WaitGroup
	var tBlocks, tIndex, tMeta time.Duration
	errs := make(chan error, 6)
	var upCh chan upJob
	upCtx, upCancel := context.WithCancel(ctx)
	defer upCancel()
	var claimed sync.Map // Sha: one PUT per distinct block
	if !chunked && len(dirty) >= m.d.cfg.Parallelism {
		// The upload workers' buffers and each PUT's own copy of its body
		// now live beside the compose workers' instead of after them: a
		// large commit charges them to its hold, as a chunked one charges
		// its plan, so the host's large commits take the pool in turn.
		if err := m.d.chargeHold(hctx, uploadHoldBytes(m.d.cfg.Parallelism)); err != nil {
			return failIntent(err)
		}
	}
	if !chunked {
		upCh = make(chan upJob, len(dirty))
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() { tBlocks = time.Since(t0) }()
			errs <- m.parallelJobs(upCtx, upCh, func(j upJob, buf []byte) error {
				up, err := m.uploadBlock(upCtx, e, base, j.blk, j.sha, buf, fastAck, fa)
				if up {
					uploaded.Add(1)
				}
				return err
			})
		}()
	}
	cerr := m.parallel(ctx, len(dirty), func(i int, buf []byte) error {
		// A format 2 commit going behind the ack takes what the write-behind
		// staged (stagebehind.go): the block is on L1, and its pins are the
		// ack's below.
		if sha, ok := m.wbReuse(ctx, e, base, dirty[i], buf); ok && (!chunked || behindOK) {
			newMap.Set(dirty[i], sha)
			reused[i] = true
			nReused.Add(1)
			return nil
		}
		sha, err := m.composeBlockL1(ctx, e, base, dirty[i], buf, keep)
		if err != nil {
			return fmt.Errorf("block %d: %w", dirty[i], err)
		}
		newMap.Set(dirty[i], sha)
		if upCh != nil && !sha.IsZero() {
			if _, dup := claimed.LoadOrStore(sha, struct{}{}); !dup {
				upCh <- upJob{sha, dirty[i]}
			}
		}
		return nil
	})
	if upCh != nil {
		close(upCh)
	}
	if cerr != nil {
		upCancel()
		wg.Wait()
		return failIntent(cerr)
	}
	var behind *behindPlan
	if behindOK {
		// What fits under the unsaved bounds goes behind the ack; the rest
		// is chunk-written before it (below).
		if blocks := changedBlocks(base, newMap, dirty); len(blocks) > 0 {
			m.stagedFirst(blocks)
			// Reserved until the job holds the bytes (trackBehind, deferred
			// below, runs first) or the try gave up.
			room, unreserve := m.behindReserve(len(blocks))
			defer unreserve()
			if room < len(blocks) {
				mountMax, hostMax := m.d.behindBounds()
				_, hostBytes := m.d.BehindBacklog()
				log.Printf("[vold] %s commit %s: %d of %d changed blocks go behind the ack (unsaved: mount %d of %d MiB, host %d of %d MiB); the rest are stored before it",
					m.key(), e.commitID, room, len(blocks), m.behind.bytes.Load()>>20, mountMax>>20, hostBytes>>20, hostMax>>20)
				blocks = blocks[:room]
			}
			if len(blocks) > 0 {
				nodes, recipes := m.takeStaged(blocks)
				behind = m.startBehindPins(upCtx, e, base, blocks, nodes)
				behind.prepared = recipes
				// Pins not handed to a job (a failed try) go back.
				defer func() {
					if !behind.handed {
						behind.release(m.d, org)
					}
				}()
			}
		}
	}
	dirtySegs := map[int]bool{}
	for _, blk := range dirty {
		dirtySegs[int(blk/SegmentBlocks)] = true
	}
	desc, bodies := newMap.Describe(dirtySegs)
	imgJSON := desc.Canonical()
	imageSha := sum(imgJSON).String()
	tCompose := time.Since(t0)
	// The commit landed already, of this image: it keeps the index it was
	// recorded with (lookupLanded). Of another image it writes nothing: its
	// image.json and index.bin, at the commit's own keys, would go over the
	// recorded ones, and the control plane answers the submit from the row
	// (it never compares the image), so every load of the commit failed.
	// The try fails before any of its commit files is stored, and alerts.
	keepRecorded := recorded != nil && recorded.ImageSha == imageSha
	if recorded != nil && !keepRecorded {
		upCancel()
		wg.Wait()
		err := fmt.Errorf("commit %s was recorded with image %s, this try composed %s: its files are not written over the recorded ones",
			e.commitID, recorded.ImageSha, imageSha)
		if m.otherImage.CompareAndSwap(false, true) {
			m.d.alert("vold.commit_recorded_other_image", err, map[string]string{"mountId": st.MountID, "volumeId": st.VolumeID, "commitId": e.commitID})
		}
		return failIntent(err)
	}
	// The hint for the next mounts of this commit (boottrace.go): stored
	// while the blocks upload, so that it is usually there when the commit
	// is, by a commit with an intent (the control plane drops the hint of
	// one that never lands with the intent); a small inline commit without
	// one stores it after landing.
	traceEarly := imageSha != st.BaseRef.ImageSha && !e.carrier && (!inline || len(dirty) > lazyIntentBlocks)
	if traceEarly {
		m.carryTrace(CommitRef{CommitID: e.commitID, ImageSha: imageSha}, m.recentAfter(newMap, dirty))
	}

	// Without the inline commit the map goes up at once, beside the index
	// build, as before.
	earlyMeta := !inline && !e.carrier
	if earlyMeta {
		wg.Add(1)
		go func() {
			defer wg.Done()
			objs := []MetaObject{{Kind: MetaImage, Sha: imageSha, Body: imgJSON}}
			for _, b := range bodies {
				objs = append(objs, MetaObject{Kind: MetaMaps, Sha: sum(b).String(), Body: b})
			}
			errs <- m.d.uploadMeta(ctx, org, st.VolumeID, e.commitID, objs)
		}()
	}
	// The file index, from the frozen image in userspace. Its pages come
	// back unstored: they are sent inline or uploaded below.
	var idx IndexResult
	// A single-writer mount's commit needs no index to be saved: it goes
	// without one and the index follows (asyncindex.go).
	async := m.asyncIndexOK(st, e, chunked, adoptSent)
	// A format 2 single writer (a root disk) builds its index inline, for
	// its chunk plan, but a failed build does not fail the save.
	soft := m.softIndexOK(st, e, chunked, adoptSent)
	if soft && m.indexSlow.Load() {
		// This mount's tree already ran its inline index past the budget:
		// the late index does it from here on.
		async = true
	}
	indexPending := false
	// What this try builds is kept should it fail, for the next try of the
	// same epoch over the same base (idxkeep.go); idxStored is the index
	// objects stored so far, across those tries.
	idxKey := keptIndexKey(e, imageSha, st.BaseCommitID, st.BaseRef, adoptSent, st.Policy.DriveLog, chunked)
	idxStored := e.keptStored(idxKey)
	idxBuilt, landed := false, false
	defer func() {
		if landed {
			e.dropIndex()
			e.dropJournal(m.dir)
		} else if idxBuilt {
			e.keepIndex(m.dir, idxKey, idx, idxStored)
		}
	}()
	enterStage(ctx, "index")
	idxErr := func() error {
		defer func() { tIndex = time.Since(t0) }()
		if imageSha == st.BaseRef.ImageSha && !e.carrier {
			if indexSha != "" {
				return nil
			}
			// The base's own index has not landed (it was committed
			// without one): the same image goes without one too, and the
			// control plane takes it as the noop it is. Inline, it is built.
			if async {
				indexPending = true
				return nil
			}
		}
		if async {
			indexSha, indexPending = "", true
			logical, files = st.LastLogical, st.LastFiles
			return nil
		}
		if m.d.cfg.Index == nil {
			return ErrNoIndexer
		}
		pin := &layerSet{frozen: []*epoch{e}, base: base, commit: true}
		if e.carrier {
			pin = &layerSet{base: base}
		}
		if kept, k, ok := e.keptIndex(idxKey); ok {
			idx = kept
			log.Printf("[vold] %s commit %s: index kept from the try %s ago (%d pages); not built again",
				m.key(), e.commitID, time.Since(k.at).Round(time.Second), k.pages)
		} else {
			bctx := hctx
			if soft {
				var cancel context.CancelFunc
				bctx, cancel = context.WithTimeout(hctx, softIndexBudget)
				defer cancel()
			}
			err := safely(func() error {
				var berr error
				idx, berr = m.d.cfg.Index.Build(bctx, IndexReq{Org: org, VolumeID: st.VolumeID, CommitID: e.commitID,
					Base: st.BaseRef, Image: view{ls: pin, br: commitReader{m}}, Dirty: e.dirtyExtents(), Helper: m.d.cfg.Helper, NoUpload: true,
					Adopt: adoptSent, DriveLog: st.Policy.DriveLog, Files: chunked, Drive: st.Drive && st.MountPath != "/"})
				return berr
			})
			if err != nil {
				if soft && hctx.Err() == nil && errors.Is(bctx.Err(), context.DeadlineExceeded) {
					m.indexSlow.Store(true)
				}
				return fmt.Errorf("index: %w", err)
			}
			idxBuilt = true
		}
		indexSha = sum(idx.Root).String()
		logical, files = idx.LogicalBytes, idx.FileCount
		stats.ChangedPaths, stats.DeletedPaths = idx.ChangedPaths, idx.DeletedPaths
		return nil
	}()
	m.refreshBaseIndex(ctx, st, idxErr)
	if idxErr != nil && soft && ctx.Err() == nil {
		// The 2026-10-27 shape on a chunked root: the index could not be
		// built, and the save must not fail with it. The commit goes without
		// its index and without file extents (its changed blocks are cut as
		// pieces, which only costs dedup); the late index follows.
		log.Printf("[vold] %s commit %s: index not built (%v); saving without it, the late index follows", m.key(), e.commitID, idxErr)
		idx, idxErr = IndexResult{}, nil
		indexSha, indexPending = "", true
		logical, files = st.LastLogical, st.LastFiles
	}
	if idxErr == nil && keepRecorded && indexSha != recorded.IndexSha {
		// The try that landed stored its index (or left it to the late
		// index, ""): this one's bytes, of another build, never go over it.
		log.Printf("[vold] %s commit %s landed in an earlier try with index %q; keeping it (this try built %q)", m.key(), e.commitID, recorded.IndexSha, indexSha)
		indexSha, indexPending = recorded.IndexSha, recorded.IndexSha == ""
	}
	var chunkRes ChunkedResult
	var tChunks time.Duration
	// The wait for the chunk write's last catalog reports, handed over when
	// its recipes are stored: they tell the catalog where this commit's new
	// chunks went, which the head CAS need not wait for, so they run beside
	// it. The try still ends after them (cut short once ctx is done), as it
	// did: right after the CAS, or here on any other return. Set by the
	// write's goroutine before wg.Done; every return below comes after
	// wg.Wait.
	var reportsWait func() int
	awaitReports := func() {
		if reportsWait != nil {
			chunkRes.CatalogErrors += reportsWait()
			reportsWait = nil
		}
	}
	defer awaitReports()
	enterStage(ctx, "upload")
	useBehind := false
	// The pins the index build overlapped with, then the blocks they leave to
	// the chunk writer. A commit going behind the ack runs this after the
	// metadata upload has started: the two are independent, and with pins
	// awaited first the pages only started to upload when the pins ended,
	// which is most of a large save's wait for its ack.
	var tPins time.Duration
	startChunks := func() {
		// The pins the index build overlapped with: the blocks durable on L1
		// and the L2 are chunk-written behind the ack; the others (over the
		// unsaved bounds, or refused by L1 or the L2) before it, here.
		wdirty := dirty
		if behind != nil && idxErr == nil {
			<-behind.done
			tPins = time.Since(t0)
			pinned := behind.pinned()
			if behind.err == nil && len(pinned) > 0 {
				useBehind = true
				if n := len(behind.blocks) - len(pinned); n > 0 {
					log.Printf("[vold] %s commit %s: L1 or the L2 refused %d of %d blocks (%v); they are stored before the ack", m.key(), e.commitID, n, len(behind.blocks), behind.refusedErr)
				}
				in := make(map[Sha]bool, len(pinned))
				for _, b := range pinned {
					if sha, err := ParseSha(b.Sha); err == nil {
						in[sha] = true
					}
				}
				wdirty = nil
				for _, blk := range dirty {
					if !in[newMap.At(blk)] {
						wdirty = append(wdirty, blk)
					}
				}
			} else {
				why := behind.err
				if why == nil {
					why = behind.refusedErr
				}
				log.Printf("[vold] %s commit %s: %d blocks could not be pinned on L1 and the L2 (%v); storing them before the ack", m.key(), e.commitID, len(behind.blocks), why)
				behind.release(m.d, org)
				behind.handed = true
			}
		}
		if chunked && idxErr == nil && len(wdirty) > 0 {
			enterStage(ctx, "chunks")
			// Beside the map and index uploads: the commit is invisible until
			// the head CAS, so their order is free. The writer takes the files
			// over: nothing after it reads them, and a commit of millions of
			// files holds them for as long as it chunks.
			wg.Add(1)
			go func(files []FileExtents) {
				defer wg.Done()
				defer func() { tChunks = time.Since(t0) }()
				var err error
				// It reads the epoch's files: a fault fails this commit (and
				// fences a live epoch), never the daemon.
				defer faultsAsPanics()()
				defer func() {
					if p := recover(); p != nil {
						m.notePanic("chunked blocks", p)
						errs <- fmt.Errorf("chunked blocks: panic: %v", p)
					}
				}()
				chunkRes, err = m.writeChunked(hctx, e, base, newMap, wdirty, files, func(wait func() int) { reportsWait = wait })
				if err != nil {
					err = fmt.Errorf("chunked blocks: %w", err)
				}
				errs <- err
			}(idx.Files)
			if !useBehind {
				idx.Files = nil // the behind job keeps them otherwise
			}
		}
	}
	if behind == nil {
		startChunks()
	}
	if idxErr == nil && st.Policy.DriveLog && !e.carrier && e.logEarly != indexSha {
		// The entries a receiver applies from the entry alone (a small
		// file's bytes, a removal, a folder made or removed) go on the log
		// now, while the blocks still upload: the control plane holds them
		// durably, and takes them before the commit it has not recorded yet.
		// Everything else waits for the commit, below.
		var early []LogChange
		for _, c := range idx.LogChanges {
			if c.SelfContained() {
				early = append(early, c)
			}
		}
		if len(early) > 0 {
			e.logEarly = indexSha
			m.d.queueDriveLog(st.MountID, DriveLogReq{Commit: CommitRef{CommitID: e.commitID, ImageSha: imageSha, IndexSha: indexSha, SizeBytes: newMap.SizeBytes}, Entries: early, Generation: st.Generation})
		}
	}
	var meta []MetaObject // sent inline
	if idxErr == nil && e.carrier && len(idx.Removed) == 0 {
		// The guest still has every copy: settled, and nothing to carry.
		wg.Wait()
		m.d.commitUploads.Add(-1)
		uploading = false
		landed = true
		m.adoptSettled(adoptSent, idx.Adopted)
		res.Outcome, res.HeadCommitID, res.Ref = "noop", st.BaseCommitID, ptr(st.BaseRef)
		return res, nil
	}
	if idxErr != nil {
		errs <- idxErr
	} else {
		var objs []MetaObject
		if !earlyMeta {
			objs = append(objs, MetaObject{Kind: MetaImage, Sha: imageSha, Body: imgJSON})
			for _, b := range bodies {
				objs = append(objs, MetaObject{Kind: MetaMaps, Sha: sum(b).String(), Body: b})
			}
		}
		if idx.Root != nil && !idx.RootStored && !keepRecorded {
			// An index page or root an earlier try stored goes up once. The
			// store's known set already skips most such pages; index.bin,
			// a commit file, it does not.
			for _, p := range idx.Pages {
				if sha := sum(p).String(); !idxStored.fresh(sha) {
					objs = append(objs, MetaObject{Kind: MetaIdx, Sha: sha, Body: p})
				}
			}
			if !idxStored.fresh(indexSha) {
				objs = append(objs, MetaObject{Kind: MetaIndex, Sha: indexSha, Body: idx.Root})
			}
		}
		if inline && metaFits(objs) {
			meta = objs
		} else if len(objs) > 0 {
			// The upload owns the pages now, and lets each go once stored:
			// a commit of millions of paths encodes gigabytes of them, and
			// held here they outlived their upload by the whole chunk write.
			// A built index is kept for a retry first (spilled to disk past
			// idxKeepMemMax): a retry must never reuse it without its pages.
			if idxBuilt {
				e.keepIndex(m.dir, idxKey, idx, idxStored)
			}
			idx.Pages = nil
			wg.Add(1)
			go func() {
				defer wg.Done()
				defer func() { tMeta = time.Since(t0) }()
				errs <- m.d.uploadMetaNoting(ctx, org, st.VolumeID, e.commitID, objs, func(o MetaObject) {
					if o.Kind == MetaIdx || o.Kind == MetaIndex {
						idxStored.note(o.Sha)
					}
				})
			}()
		}
	}
	if behind != nil {
		startChunks()
	}
	wg.Wait()
	// Nothing after the wave charges the hold, and what it counted (the
	// pages, the chunk plan) is let go: the control plane's answer, which
	// a blip can stretch to minutes, does not keep the host's other large
	// commits waiting.
	releaseHold()
	close(errs)
	m.d.commitUploads.Add(-1)
	uploading = false
	tWave := time.Since(t0)
	for err := range errs {
		if err != nil {
			// Where a failed wave spent its time: a commit that keeps
			// running into its deadline says which stage ate it.
			log.Printf("[vold] %s commit %s wave failed: dirty=%d index=%s blocks=%s meta=%s wave=%s",
				m.key(), e.commitID, len(dirty), tIndex.Round(time.Millisecond), tBlocks.Round(time.Millisecond),
				tMeta.Round(time.Millisecond), tWave.Round(time.Millisecond))
			return failIntent(err)
		}
	}
	// How fast this mount's cuts drain: what the backpressure projects the
	// unsaved age with (backpressure.go rpoRate). The upload's rate only: a
	// chunked commit builds its index before it uploads, a cost per commit
	// that slowing the writer cannot shorten (main2 2026-11-05: ~35 s of
	// index on every commit read as a 14 MB/s drain).
	m.noteDrain(e.bm.setUnits.Load()*UnitSize, uploadTime(chunked, tWave, tIndex))
	// The image and its segments are this host's own from now on.
	_ = writeFile(filepath.Join(m.d.cfg.DataDir, "images", imageSha), imgJSON)
	for _, b := range bodies {
		_ = writeFile(filepath.Join(m.d.cfg.DataDir, "maps", sum(b).String()), b)
	}
	req := CommitReq{
		VolumeID: st.VolumeID, MountID: st.MountID, CommitID: e.commitID, Generation: st.Generation,
		BaseCommitID: st.BaseCommitID, SubPath: st.SubPath, ImageSha: imageSha, IndexSha: indexSha,
		SizeBytes: newMap.SizeBytes, LogicalBytes: logical, FileCount: files, Meta: meta, Zstd: st.Policy.sendZstd(),
		// A removal the commit carries is this mount's own change. A sub_path
		// mount's copies are judged the same way: its index and its copy
		// records both name paths under the mount, and a merge of a copy
		// (head's vid) or of head's own removal changes nothing but can
		// undo what head did since.
		ForeignOnly:  idx.ForeignOnly && len(idx.Removed) == 0,
		FoldersOnly:  idx.ForeignOnly && idx.FoldersOnly && len(idx.Removed) == 0,
		Unchanged:    unchangedIndex(idxErr, indexPending, e.carrier, indexSha, st.BaseRef.IndexSha, idx),
		IndexPending: indexPending,
	}
	// Fast ack: the blocks acknowledged on L1 and the L2 are recorded in one
	// durable marker before the control plane hears of the commit.
	faSet := fa
	if n, why := fa.refusal(); n > 0 {
		log.Printf("[vold] %s commit %s: L1 or the L2 refused %d of %d blocks (%v); they were stored before the ack", m.key(), e.commitID, n, len(dirty), why)
	}
	var bjob *behindJob
	if useBehind {
		faSet = behind.fa
		// Whatever happens next, the pins are the job's or the flush's.
		behind.handed = true
		bjob = m.behindJobFor(st, e, CommitRef{CommitID: e.commitID, ImageSha: imageSha, IndexSha: indexSha, SizeBytes: newMap.SizeBytes}, behind, idx.Files)
		idx.Files = nil
	}
	// submitSent: this try sent SubmitCommit, so the control plane may hold
	// its pending rows whatever the answer was.
	submitSent := false
	if shas, nodes, node := faSet.list(); len(shas) > 0 {
		var err error
		var key string
		if bjob != nil {
			err = m.d.recordBehind(bjob, shas) // a failure leaves no files
		} else {
			key, err = m.d.recordFastAck(e.commitID, org, shas)
		}
		if err != nil {
			log.Printf("[vold] %s commit %s: fast-ack marker: %v; storing its %d blocks in S3 first", m.key(), e.commitID, err, len(shas))
			if err := m.d.putPendingNow(ctx, org, shas); err != nil {
				return failIntent(err)
			}
		} else {
			req.PendingBlocks, req.PendingNodes, req.L2Node = shas, nodes, node
			stats.SettlesBehind = bjob != nil && !retried && !e.unsure.Load() && len(shas) == len(bjob.Blocks)
			// The PUTs (or the chunk write) start once SubmitCommit has
			// answered (or this commit gave up after sending it), never
			// before the control plane recorded the rows. A try that never
			// sent it has no rows there: its pins and files go, and the
			// next try records its own.
			if bjob != nil {
				defer func() {
					if submitSent {
						m.d.trackBehind(bjob, shas)
					} else {
						m.d.abandonBehind(bjob, shas)
					}
				}()
			} else {
				defer func() {
					if submitSent {
						m.d.trackFastAck(key, e.commitID, org, shas, m)
					} else {
						m.d.abandonFastAck(key, org, shas)
					}
				}()
			}
		}
	}
	if len(meta) > 0 {
		if err := m.d.saveMetaPending(metaPending{OrgID: org, VolumeID: st.VolumeID, CommitID: e.commitID, Meta: meta}); err != nil {
			// Without the local copy a daemon crash after the ack leaves the
			// flush to the control plane's reconciler. Send it the usual way.
			log.Printf("[vold] %s commit %s: persist inline metadata: %v; uploading it", m.key(), e.commitID, err)
			if uerr := m.d.uploadMeta(ctx, org, st.VolumeID, e.commitID, meta); uerr != nil {
				return failIntent(uerr)
			}
			req.Meta, meta = nil, nil
		}
	}
	enterStage(ctx, "submit")
	intentID, ierr := intent.wait()
	cpr := m.newCPRetry(ctx, e.commitID)
	if ierr != nil {
		// The intent's own goroutine is done (wait), and its renewals stop
		// at its error: this is the only BeginIntent of the commit in
		// flight. What it opens is submitted at once, inside its lease.
		ierr = cpr.do(ctx, "begin intent", ierr, func(ctx context.Context) error {
			in, err := cp.BeginIntent(ctx, intentReq)
			intentID = in.IntentID
			return err
		})
	}
	tIntent := time.Since(t0)
	if ierr != nil {
		m.d.dropMetaPending(e.commitID)
		return fail(fmt.Errorf("begin intent: %w", ierr))
	}
	req.IntentID = intentID
	newMap.adoptSegments(desc)
	stats.UploadedBlocks = int(uploaded.Load())
	stats.UploadedBytes = uploaded.Load() * BlockSize
	if chunked {
		stats.UploadedBlocks = chunkRes.Recipes + chunkRes.RawBlocks
		stats.UploadedBytes = chunkRes.UploadedBytes
	}
	if useBehind {
		// Stored behind the ack: counted whole, as a format 1 fast ack counts
		// its blocks (an upper bound; the chunk write stores less).
		stats.UploadedBlocks += len(bjob.Blocks)
		stats.UploadedBytes += int64(len(bjob.Blocks)) * BlockSize
	}
	stats.DurationMs = time.Since(t0).Milliseconds()
	stats.RemovedCopies, stats.ForeignRemoved = idx.Removed, idx.ForeignRemoved
	req.Stats = stats
	var planned CommitResult
	if fin != nil {
		planned = CommitResult{CommitID: e.commitID, Outcome: "fast", HeadCommitID: e.commitID,
			Overwritten: []Overwrite{}, Skipped: []Overwrite{}, DurationMs: time.Since(fin.t0).Milliseconds()}
		req.Command = &CommitCommand{IDs: fin.ids, Result: planned}
	}
	req.SaveAfter = m.saveAfter(e)
	tCAS0 := time.Now()
	// The point of no return: once sent, the head CAS may land, and a try
	// cut after it would leave its epoch frozen under an id the control
	// plane recorded. A handoff never cuts it (handoff.go): it waits for
	// the answer.
	if !try.submit() {
		m.d.dropMetaPending(e.commitID)
		return fail(fmt.Errorf("submit commit: %w", context.Cause(ctx)))
	}
	intent.submitting.Store(true)
	submitSent = true
	resp, err := cp.SubmitCommit(ctx, req)
	err = cpr.do(ctx, "submit commit", err, func(ctx context.Context) error {
		var serr error
		resp, serr = cp.SubmitCommit(ctx, req)
		return serr
	})
	tCAS := time.Since(tCAS0)
	awaitReports()
	if err == nil {
		cpr.landed()
		if req.Stats.SettlesBehind {
			// Answered, so no later try of the commit stores anything.
			bjob.receipt = &settleReceipt{m: m, epoch: e.id}
		}
	}
	if err != nil {
		m.d.dropMetaPending(e.commitID)
		if indexPending && indexRequired(err) {
			// Not a fast-forward of a single writer after all: this mount
			// indexes inline from now on (the retry builds it).
			m.noAsync.Store(true)
			log.Printf("[vold] %s commit %s: the control plane wants its index (%v); indexing inline from now on", m.key(), e.commitID, err)
		}
		return fail(fmt.Errorf("submit commit: %w", err))
	}
	if len(meta) > 0 {
		if resp.Outcome == "noop" {
			m.d.dropMetaPending(e.commitID)
		} else {
			// The control plane holds the metadata (it refuses the commit
			// otherwise) and serves it until this flush lands.
			m.d.queueMetaFlush(e.commitID)
		}
	}
	// The new image lives in the commit's own directory, even for a sub_path
	// mount, so its ref names no derived image.
	ref := CommitRef{CommitID: e.commitID, ImageSha: imageSha, IndexSha: indexSha, SizeBytes: newMap.SizeBytes}
	if resp.Outcome == "noop" {
		ref = st.BaseRef
	}
	if indexPending && resp.Outcome != "noop" {
		// Before mergeDown: the extents come from the epoch's bitmap.
		m.d.queueIndex(&indexJob{Org: org, VolumeID: st.VolumeID, MountID: st.MountID, Ref: ref, Parent: st.BaseRef,
			Dirty: e.dirtyExtents(), L2: st.Policy.L2, Format: st.Policy.Format, QueuedAt: time.Now()})
	}
	if !e.carrier {
		e.landed.Store(true)
		m.mergeDown(e, newMap)
		m.wbForget(e.id)
	}
	var demoted int
	if resp.Outcome == "fast" && !e.carrier {
		demoted = m.d.l1.Demote(org, superseded(base, newMap, dirty))
	}
	if resp.Outcome != "noop" && !e.carrier {
		// The new base's mark, or none: an older one names another image.
		m.saveReplayMark(ref.ImageSha, e.mark)
	}
	now := time.Now().UTC()
	m.stMu.Lock()
	if resp.Outcome != "noop" {
		m.st.BaseCommitID = e.commitID
		m.st.BaseRef = ref
		if imageSha != st.BaseRef.ImageSha {
			m.st.LastLogical, m.st.LastFiles = logical, files
		}
	}
	switch {
	case resp.Outcome == "queued" && resp.MergeJobID != "":
		m.st.PendingJobs = append(m.st.PendingJobs, pendingJob{JobID: resp.MergeJobID, CommitID: e.commitID, BaseID: st.BaseCommitID})
	case resp.Outcome == "fast":
		m.st.PendingJobs = nil // fast means head was our base: nothing of ours is pending
	}
	m.followAckPolicyLocked(resp.AckPolicy)
	if e.rp() != nil {
		m.st.Replayed = true
	}
	// This commit is head and holds the replay's blocks (the first epoch):
	// the chains the replay sealed are no longer needed.
	pruneSealed := resp.Outcome == "fast" && !e.carrier && len(m.st.SealedChains) > 0
	m.st.LastCommitID = m.st.BaseCommitID
	m.st.LastCommitAt = now
	wasUnflushed := !m.st.UnflushedAt.IsZero()
	m.st.UnflushedAt = time.Time{}
	if m.tooLarge.Swap(false) {
		log.Printf("[vold] %s commit %s saved the folder tree again: no longer degraded", m.key(), e.commitID)
	}
	baseImage := m.st.BaseRef.ImageSha
	_ = m.saveStateLocked()
	m.stMu.Unlock()
	if pruneSealed {
		m.pruneSealedChains()
	}
	// base.bin follows behind: a restart that finds it older than the state
	// rebuilds it from the image (see load).
	m.persistBase(newMap, baseImage)
	if resp.Outcome != "noop" {
		if !traceEarly {
			m.carryTrace(ref, m.recentAfter(newMap, dirty))
		}
		m.noteRecent(newMap, dirty)
	}
	m.lastErr.Store(nil)
	m.putOff.Store(nil)
	if m.diskFull.Swap(false) {
		log.Printf("[vold] %s commit %s opened its next epoch again: no longer degraded by a full host disk", m.key(), e.commitID)
		wasUnflushed = true // the report clears the code
	}
	if m.closed.Load() {
		go m.reportClosed()
	} else if wasUnflushed {
		go func() {
			rctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			m.report(rctx)
		}()
	}
	res.Outcome = resp.Outcome
	res.HeadCommitID = resp.HeadCommitID
	res.MergeJobID = resp.MergeJobID
	res.DurationMs = time.Since(t0).Milliseconds()
	if done := finishedOf(fin, resp); len(done) > 0 {
		// The control plane finished these commands with the planned result
		// in the head CAS's transaction: it is the answer, as recorded.
		res.Outcome, res.HeadCommitID, res.MergeJobID, res.DurationMs = planned.Outcome, planned.HeadCommitID, "", planned.DurationMs
		res.Finished = done
	}
	if chunked && !useBehind {
		log.Printf("[vold] %s commit %s chunked: recipes=%d whole=%d packs=%d new=%d (%d B) dedup=%d waited=%d uploaded=%d B catalogErrors=%d plan=%dms (blocked=%dms drain=%dms) catalog=claims:%dms,reg:%dms,polls:%dms,reports:%dms wait=%dms chunks=%s",
			m.key(), e.commitID, chunkRes.Recipes, chunkRes.RawBlocks, chunkRes.Packs, chunkRes.NewChunks, chunkRes.NewBytes, chunkRes.DedupChunks,
			chunkRes.WaitedChunks, chunkRes.UploadedBytes, chunkRes.CatalogErrors, chunkRes.PlanMs, chunkRes.PlanBlockedMs, chunkRes.PlanDrainMs,
			chunkRes.ClaimsMs, chunkRes.RegMs, chunkRes.PollsMs, chunkRes.ReportsMs, chunkRes.WaitMs, tChunks.Round(time.Millisecond))
	}
	log.Printf("[vold] %s commit %s %s: dirty=%d uploaded=%d reused=%d pending=%d inline=%d sync=%s pause=%s replay=%s compose=%s index=%s blocks=%s meta=%s wave=%s intent=%s cas=%s total=%s l1_kept=%d l1_cloned=%d l1_frag=%d l1_dropped=%d l1_demoted=%d pins=%s",
		m.key(), e.commitID, resp.Outcome, len(dirty), stats.UploadedBlocks, nReused.Load(), len(req.PendingBlocks), len(meta),
		e.sync.Round(time.Millisecond), e.pause.Round(time.Millisecond), tReplay.Round(time.Millisecond), tCompose.Round(time.Millisecond),
		tIndex.Round(time.Millisecond), tBlocks.Round(time.Millisecond), tMeta.Round(time.Millisecond), tWave.Round(time.Millisecond),
		tIntent.Round(time.Millisecond), tCAS.Round(time.Millisecond), time.Since(t0).Round(time.Millisecond), keep.kept.Load(), keep.cloned.Load(), keep.frag.Load(), keep.dropped.Load(), demoted, tPins.Round(time.Millisecond))
	res.Ref = &ref
	landed = true
	if !retried {
		// What this save cost besides its upload (the freeze, a journal
		// replay, compose, the index, the head CAS): the RPO's projection
		// counts it once per commit (backpressure.go noteFixed). A retry's
		// time includes its backoff, not the commit's own cost.
		m.noteFixed(e.pause + time.Since(t0) - uploadTime(chunked, tWave, tIndex))
	}
	m.adoptSettled(adoptSent, idx.Adopted)
	if st.Policy.DriveLog && resp.Outcome != "noop" && len(idx.LogChanges) > 0 {
		if len(req.PendingBlocks) > 0 {
			// Only on L1/L2 until the PUTs land: the merge carries it.
			log.Printf("[vold] %s drive log: commit %s has %d blocks not yet in S3: not appended", m.key(), e.commitID, len(req.PendingBlocks))
		} else {
			// The early append's rows are reused (keyed by commit and path);
			// one it could not deliver lands now, through the commit.
			entries := make([]LogChange, len(idx.LogChanges))
			for i, c := range idx.LogChanges {
				entries[i] = c.plain()
			}
			m.d.queueDriveLog(st.MountID, DriveLogReq{Commit: ref, Entries: entries, Generation: st.Generation})
		}
	}
	return res, nil
}

// followAckPolicyLocked applies the flags a commit's answer carried, for this
// mount's next commit. Callers hold stMu.
func (m *Mount) followAckPolicyLocked(p *AckPolicy) {
	NoteAckPolicy(p)
	if p == nil || (m.st.Policy.L2 == p.L2 && m.st.Policy.FastAck == p.FastAck) {
		return
	}
	log.Printf("[vold] %s policy: l2 %v -> %v, fast ack %v -> %v", m.key(), m.st.Policy.L2, p.L2, m.st.Policy.FastAck, p.FastAck)
	m.st.Policy.L2, m.st.Policy.FastAck = p.L2, p.FastAck
}

// finishedOf is what of fin's commands the control plane finished with this
// commit: only a fast-forward, and only ids that were sent.
func finishedOf(fin *commitFinish, resp CommitResp) []string {
	if fin == nil || resp.Outcome != "fast" {
		return nil
	}
	var out []string
	for _, id := range resp.CommandsFinished {
		if slices.Contains(fin.ids, id) && !slices.Contains(out, id) {
			out = append(out, id)
		}
	}
	return out
}

// unchangedIndex reports whether a commit's file index is its base's: built
// (or the base's own, for an image identical to it), with no placed copy
// missing, and either the same bytes or an empty delta (IndexResult.Unchanged).
// A commit without its index, or a carrier, never is.
func unchangedIndex(idxErr error, indexPending, carrier bool, indexSha, baseIndexSha string, idx IndexResult) bool {
	if idxErr != nil || indexPending || carrier || indexSha == "" || baseIndexSha == "" || len(idx.Removed) > 0 {
		return false
	}
	return indexSha == baseIndexSha || idx.Unchanged
}

// superseded lists the blocks of old that a commit's dirty blocks replaced
// and that cur no longer holds anywhere: cache entries the committing
// lineage will not read again. A block another volume or an older fork
// still reads only goes earlier under pressure, and comes back on its next
// read.
func superseded(old, cur *ImageMap, dirty []int64) []Sha {
	gone := map[Sha]bool{}
	for _, blk := range dirty {
		if blk >= old.NBlocks() {
			continue
		}
		s := old.At(blk)
		if s.IsZero() || (blk < cur.NBlocks() && cur.At(blk) == s) {
			continue
		}
		gone[s] = true
	}
	if len(gone) == 0 || !cur.Complete() {
		return nil // a map not loaded whole cannot say what it no longer holds
	}
	cur.Each(func(_ int64, s Sha) bool {
		delete(gone, s)
		return len(gone) > 0
	})
	out := make([]Sha, 0, len(gone))
	for s := range gone {
		out = append(out, s)
	}
	return out
}

// persistBase writes base.bin and its tag behind a commit. A write that a
// later commit (or makeDurable, or retire) overtook is skipped.
func (m *Mount) persistBase(img *ImageMap, imageSha string) {
	if m.superseded.Load() {
		return
	}
	gen := m.baseGen.Add(1)
	m.baseWG.Add(1)
	go func() {
		defer m.baseWG.Done()
		m.baseMu.Lock()
		defer m.baseMu.Unlock()
		if m.baseGen.Load() != gen || m.superseded.Load() {
			return
		}
		if err := writeBaseDelta(m.dir, img, m.baseOnDisk, imageSha); err != nil {
			m.baseOnDisk = nil
			if !errors.Is(err, errBasePartial) {
				log.Printf("[vold] %s persist base: %v", m.key(), err)
			}
			return
		}
		m.baseOnDisk = img
	}()
}

// metaFits reports whether a commit's metadata is small enough to send
// inline with the head CAS.
func metaFits(objs []MetaObject) bool {
	if len(objs) > InlineMetaMaxObjects {
		return false
	}
	var n int
	for _, o := range objs {
		n += len(o.Body)
	}
	return n <= InlineMetaMaxBytes
}

// uploadMeta stores metadata objects in S3: image.json and index.bin in the
// commit's directory, map segments and index pages by sha, Parallelism at a
// time (one goroutine each held every page of a large commit twice: each
// encoded its copy before waiting for a slot in the store). It drops each
// object's body once stored (objs[i].Body = nil): no caller reads them
// after the upload, and the index pages of a large commit are gigabytes.
func (d *Daemon) uploadMeta(ctx context.Context, org, volumeID, commitID string, objs []MetaObject) error {
	return d.uploadMetaNoting(ctx, org, volumeID, commitID, objs, nil)
}

// uploadMetaNoting is uploadMeta calling stored (when set) for each object
// stored (before its body is dropped). An index page or root is sent again on a transient
// failure (putIndexObject).
func (d *Daemon) uploadMetaNoting(ctx context.Context, org, volumeID, commitID string, objs []MetaObject, stored func(MetaObject)) error {
	if len(objs) == 0 {
		return nil
	}
	errc := make(chan error, len(objs))
	next := make(chan int)
	var wg sync.WaitGroup
	for w := 0; w < min(len(objs), max(d.cfg.Parallelism, 1)); w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range next {
				if err := d.putMeta(ctx, org, volumeID, commitID, objs[i]); err != nil {
					errc <- err
				} else if stored != nil {
					stored(objs[i])
				}
				objs[i].Body = nil
			}
		}()
	}
	for i := range objs {
		next <- i
	}
	close(next)
	wg.Wait()
	close(errc)
	return <-errc
}

// putMeta stores one metadata object.
func (d *Daemon) putMeta(ctx context.Context, org, volumeID, commitID string, o MetaObject) error {
	var err error
	switch o.Kind {
	case MetaImage:
		err = d.cfg.Objects.PutCommitFile(ctx, org, volumeID, commitID, "image.json", o.Body)
	case MetaIndex:
		err = putIndexObject(ctx, func(ctx context.Context) error {
			return d.cfg.Objects.PutCommitFile(ctx, org, volumeID, commitID, "index.bin", o.Body)
		})
	case MetaMaps:
		_, err = d.cfg.Objects.PutMap(ctx, org, o.Body)
	case MetaIdx:
		err = putIndexObject(ctx, func(ctx context.Context) error { return d.cfg.Objects.PutIdx(ctx, org, o.Body) })
	default:
		err = fmt.Errorf("unknown metadata kind %q", o.Kind)
	}
	if err != nil {
		return fmt.Errorf("put %s %s: %w", o.Kind, o.Sha, err)
	}
	return nil
}

// composeKeep decides how step 1 puts a commit's composed blocks into L1.
// Format 1 copies every one in: uploadBlock reads it back from there.
// Format 2 never reads it back (the chunk plan reads the frozen image), so
// L1 only serves the reads after the merge, which should hit it: the next
// job on the same disk, a resume, the next compose. A block the epoch wrote
// whole is byte for byte its range of the frozen overlay, so format 2
// reflinks that range into L1 (FICLONERANGE), which writes no data; the
// extents stay shared copy-on-write, so the overlay's later fate never
// changes the cached block. A clone holds the overlay inode's lock
// exclusively (XFS), and a reader of the frozen epoch (the guest, the other
// compose workers) waits behind every queued one, so one clone runs at a
// time; the lock serializes them anyway. A clone costs time per extent of
// its source range, so a range in more than cloneMaxExtents extents (small
// random writes) is copied instead, and a copy of it is unfragmented. The
// clones are capped at half of L1 per epoch, so one large epoch does not
// evict every other mount's blocks. Past the cap the epoch keeps its highest
// whole blocks, the cut decided before compose (cloneFrom): a disk fills
// upward, so they are what it wrote last and reads next, where the order
// the workers reach the cap in would keep the lowest. A whole block below
// the cut is not kept.
// Where the filesystem cannot reflink, and for the fragmented ranges, the
// whole blocks are copied against a budget of a quarter of L1 per epoch,
// which spares a large epoch's compose a local write of every byte and the
// other mounts their cached blocks; past it a whole block is not kept and
// reads from the store after the merge. A block with base, zero or replayed units
// is always copied in: those are few, mostly filesystem metadata, and the
// next compose reads them as its base.
type composeKeep struct {
	e       *epoch
	budget  int64 // copied whole blocks; < 0: no budget
	reflink bool  // whole blocks are reflinked from the overlay
	cloneMu sync.Mutex
	noClone atomic.Bool
	kept    atomic.Int64 // in L1, cloned or copied
	cloned  atomic.Int64
	frag    atomic.Int64 // whole blocks copied, not cloned: too many extents
	dropped atomic.Int64

	// cloneFrom: the lowest block a whole block is reflinked from; the
	// whole blocks below it are past the clone cap.
	cloneFrom int64
}

// cloneMaxExtents: a whole block whose overlay range is in more extents
// than this is copied, not reflinked.
const cloneMaxExtents = 8

func (m *Mount) composeKeep(e *epoch, dirty []int64, chunked bool) *composeKeep {
	k := &composeKeep{e: e, budget: -1, reflink: chunked}
	if mx := m.d.l1.Max(); chunked && mx > 0 {
		k.budget = mx / 4 / BlockSize
		k.cloneFrom = e.cloneFrom(dirty, mx/2/BlockSize)
	}
	return k
}

// cloneFrom is the lowest of the epoch's top n whole blocks (dirty in
// ascending order), so at most n are at or above it: 0 when it has no more
// than n, past every block when n is 0. The frozen epoch gives every try of
// its commit the same cut, and a retry clones the same blocks again (L1
// still holds them) rather than more. A fragmented block counts though it
// is copied, not cloned.
func (e *epoch) cloneFrom(dirty []int64, n int64) int64 {
	if int64(len(dirty)) <= n {
		return 0
	}
	if n <= 0 {
		return math.MaxInt64
	}
	for i := len(dirty) - 1; i >= 0; i-- {
		if e.wholeBlock(dirty[i]) {
			if n--; n == 0 {
				return dirty[i]
			}
		}
	}
	return 0
}

// wholeBlock reports whether the epoch wrote every unit of block blk, none
// of them replayed.
func (e *epoch) wholeBlock(blk int64) bool {
	for u := blk * unitsPerBlock; u < (blk+1)*unitsPerBlock; u++ {
		if e.bm.state(u) != unitWritten || e.rp().Has(u) {
			return false
		}
	}
	return true
}

// cloneWhole reflinks whole block blk, hashed to sha, from the epoch's
// overlay into L1. It reports whether the block is settled: cloned, refused
// by L1, or past the clone cap (not kept). Otherwise the caller copies it
// against the budget: the range is fragmented or the clone failed.
func (m *Mount) cloneWhole(keep *composeKeep, blk int64, sha Sha) bool {
	off := blk * BlockSize
	extents := rangeExtents
	if m.d.l1.extents != nil {
		extents = m.d.l1.extents
	}
	// No extent count (no FIEMAP there): the clone itself says whether it
	// can reflink.
	if n, err := extents(keep.e.ovl, off, BlockSize, cloneMaxExtents+1); err == nil && n > cloneMaxExtents {
		keep.frag.Add(1)
		return false
	}
	if blk < keep.cloneFrom {
		keep.dropped.Add(1)
		return true
	}
	keep.cloneMu.Lock()
	ok, err := m.d.l1.insertClone(m.org(), sha.String(), keep.e.ovl, off, BlockSize)
	keep.cloneMu.Unlock()
	if err == nil {
		if ok {
			keep.kept.Add(1)
			keep.cloned.Add(1)
		} else {
			keep.dropped.Add(1)
		}
		return true
	}
	if cloneUnsupported(err) && !keep.noClone.Swap(true) {
		log.Printf("[vold] %s l1: no reflink from the overlay (%v), copying whole blocks against the budget", m.key(), err)
	} else if !cloneUnsupported(err) {
		log.Printf("[vold] %s l1 reflink block %d: %v", m.key(), blk, err)
	}
	return false
}

// clones reports whether a whole block is to be reflinked into L1.
func (k *composeKeep) clones() bool { return k != nil && k.reflink && !k.noClone.Load() }

// take reports whether a composed block is copied into L1; whole: the
// epoch wrote every unit of it. Only copies count against the budget.
func (k *composeKeep) take(whole bool) bool {
	if k == nil {
		return true
	}
	for {
		n := k.e.l1Kept.Load()
		if whole && k.budget >= 0 && n >= k.budget {
			k.dropped.Add(1)
			return false
		}
		if k.e.l1Kept.CompareAndSwap(n, n+1) {
			k.kept.Add(1)
			return true
		}
	}
}

// refuse gives back the slot of a block take admitted that L1 did not store
// (the disk-reserve admit hook said no, or the write failed): it counts as
// dropped, not kept.
func (k *composeKeep) refuse() {
	if k == nil {
		return
	}
	k.e.l1Kept.Add(-1)
	k.kept.Add(-1)
	k.dropped.Add(1)
}

// composeBlock builds one dirty block (base plus the epoch's units) in buf,
// hashes it, and keeps it warm in L1. An all-zero block is a hole.
func (m *Mount) composeBlock(ctx context.Context, e *epoch, base *ImageMap, blk int64, buf []byte) (Sha, error) {
	return m.composeBlockL1(ctx, e, base, blk, buf, nil)
}

// composeBlockL1 is composeBlock with keep deciding whether the block goes
// into L1 (nil: it does).
func (m *Mount) composeBlockL1(ctx context.Context, e *epoch, base *ImageMap, blk int64, buf []byte, keep *composeKeep) (Sha, error) {
	u0 := blk * unitsPerBlock
	full, whole := true, true
	for u := u0; u < u0+unitsPerBlock; u++ {
		st, r := e.bm.state(u), e.rp().Has(u)
		if st == unitNone && !r {
			full, whole = false, false
			break
		}
		if st != unitWritten || r {
			whole = false
		}
	}
	if !full {
		if sha := base.At(blk); sha.IsZero() {
			clear(buf)
		} else if _, err := m.d.readBlock(m.readCtx(ctx), m.org(), sha, buf, 0, m.st.Policy.L2); err != nil {
			return Sha{}, err
		}
	}
	for u := u0; u < u0+unitsPerBlock; {
		st := e.bm.state(u)
		if e.rp().Has(u) {
			if err := e.rp().readUnit(u, 0, buf[(u-u0)*UnitSize:(u-u0+1)*UnitSize]); err != nil {
				return Sha{}, err
			}
			u++
			continue
		}
		if st == unitNone {
			u++
			continue
		}
		v := u + 1
		for v < u0+unitsPerBlock && e.bm.state(v) == st && !e.rp().Has(v) {
			v++
		}
		seg := buf[(u-u0)*UnitSize : (v-u0)*UnitSize]
		if st == unitZero {
			clear(seg)
		} else if _, err := e.ovl.ReadAt(seg, u*UnitSize); err != nil {
			return Sha{}, err
		}
		u = v
	}
	if isZero(buf) {
		return Sha{}, nil
	}
	sha := sum(buf)
	if whole && keep.clones() && m.cloneWhole(keep, blk, sha) {
		return sha, nil
	}
	if !keep.take(whole) {
		return sha, nil
	}
	ok, err := m.d.l1.insert(m.org(), sha.String(), buf)
	if err != nil {
		log.Printf("[vold] %s l1 insert: %v", m.key(), err)
	}
	if !ok {
		keep.refuse()
	}
	return sha, nil
}

// uploadBlock stores one composed block: from L1, or composed again from the
// still-frozen epoch if L1 dropped it. With fast ack the block is acknowledged
// once it sits durably on L1 and on the L2 (fa collects it), and its S3 PUT
// follows behind.
func (m *Mount) uploadBlock(ctx context.Context, e *epoch, base *ImageMap, blk int64, sha Sha, buf []byte, fastAck bool, fa *fastAckSet) (bool, error) {
	org, h := m.org(), sha.String()
	if _, err := m.d.l1.ReadAt(ctx, org, h, buf, 0, func(context.Context) ([]byte, error) { return nil, errRecompose }); err != nil {
		got, cerr := m.composeBlock(ctx, e, base, blk, buf)
		if cerr != nil {
			return false, cerr
		}
		if got != sha {
			return false, fmt.Errorf("block %d changed while frozen", blk)
		}
	}
	if fastAck && fa != nil && fa.giveUp(fa.refused.Load()) {
		// The wave gave up on L1 and the L2: S3 at once, at full width.
		fa.refuse(errBehindGaveUp)
	} else if fastAck && fa != nil && fa.admit() {
		t0 := time.Now()
		node, err := m.d.fastAckBlock(ctx, org, h, buf)
		if err == nil {
			fa.done(h, node, time.Since(t0), nil)
			return true, nil
		}
		fa.unadmit()
		fa.done(h, "", 0, err)
	} else if m.st.Policy.L2 {
		m.d.l2.fill(org, h, buf) // fill-on-commit, queued; never waited for
	}
	var got string
	var up bool
	var err error
	if fs, ok := m.d.cfg.Store.(freshPutter); ok && !m.isFromHead(sha) {
		got, up, err = fs.PutFresh(ctx, org, buf)
	} else {
		// A block a sync copied from head is most likely stored already: the
		// dedup HEAD saves its upload (FromHead).
		got, up, err = m.d.cfg.Store.Put(ctx, org, buf)
		if err == nil && got == h {
			m.tookFromHead(sha)
		}
	}
	if err == nil && got != h {
		return false, fmt.Errorf("block %d stored as %s, want %s", blk, got, h)
	}
	return up, err
}

var errRecompose = errors.New("vold: block left L1; composing it again")

// uploadHoldBytes is what the upload of a format 1 commit holds besides its
// compose: a 1 MiB buffer per upload worker, and the store's copy of each
// body in flight.
func uploadHoldBytes(workers int) int64 { return int64(max(1, workers)) * 2 * BlockSize }

// chargeHold charges n bytes to ctx's commit hold (Config.JournalMemory);
// the hold's release gives them back.
func (d *Daemon) chargeHold(ctx context.Context, n int64) error {
	if d.cfg.JournalMemory == nil {
		return nil
	}
	return d.cfg.JournalMemory(ctx, n)
}

// freshPutter is a store that can skip the dedup HEAD for a block that is
// most likely new (volimg.S3Store.PutFresh).
type freshPutter interface {
	PutFresh(ctx context.Context, org string, raw []byte) (string, bool, error)
}

// commitBlock composes and stores one block.
func (m *Mount) commitBlock(ctx context.Context, e *epoch, base *ImageMap, blk int64, buf []byte, fastAck bool) (Sha, bool, error) {
	sha, err := m.composeBlock(ctx, e, base, blk, buf)
	if err != nil || sha.IsZero() {
		return sha, false, err
	}
	up, err := m.uploadBlock(ctx, e, base, blk, sha, buf, fastAck, nil)
	return sha, up, err
}

// upJob is one distinct block a commit stores.
type upJob struct {
	sha Sha
	blk int64
}

// parallelJobs runs fn over the jobs received from ch, until it is closed,
// on up to Parallelism workers, each with its own 1 MiB buffer, and returns
// the first error. Every job sent is taken, so a sender never blocks on a
// failed wave; after an error or ctx's end the rest are dropped unrun.
func (m *Mount) parallelJobs(ctx context.Context, ch <-chan upJob, fn func(j upJob, buf []byte) error) error {
	errc := make(chan error, 1)
	var failed atomic.Bool
	var wg sync.WaitGroup
	for w := 0; w < max(1, m.d.cfg.Parallelism); w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			var buf []byte
			for j := range ch {
				if failed.Load() || ctx.Err() != nil {
					continue
				}
				if buf == nil {
					buf = make([]byte, BlockSize)
				}
				if err := safely(func() error { return fn(j, buf) }); err != nil {
					failed.Store(true)
					select {
					case errc <- err:
					default:
					}
				} else {
					progressed(ctx)
				}
			}
		}()
	}
	wg.Wait()
	select {
	case err := <-errc:
		return err
	default:
		return ctx.Err()
	}
}

// parallel runs fn over n items on up to Parallelism workers, each with its
// own 1 MiB buffer, and returns the first error.
func (m *Mount) parallel(ctx context.Context, n int, fn func(i int, buf []byte) error) error {
	if n == 0 {
		return nil
	}
	workers := min(m.d.cfg.Parallelism, n)
	work := make(chan int)
	errc := make(chan error, 1)
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			buf := make([]byte, BlockSize)
			for i := range work {
				if err := safely(func() error { return fn(i, buf) }); err != nil {
					select {
					case errc <- err:
					default:
					}
				} else {
					progressed(ctx)
				}
			}
		}()
	}
	for i := 0; i < n; i++ {
		if ctx.Err() != nil {
			break
		}
		work <- i
	}
	close(work)
	wg.Wait()
	select {
	case err := <-errc:
		return err
	default:
		return ctx.Err()
	}
}

// maxResubmits bounds how often one failed side commit is sent again before
// the mount gives up on it and says so.
const maxResubmits = 3

// safely runs fn, turning a panic into an error.
func safely(fn func() error) (err error) {
	defer faultsAsPanics()()
	defer func() {
		if p := recover(); p != nil {
			err = fmt.Errorf("vold: panic: %v", p)
		}
	}()
	return fn()
}

// httpStatus is the HTTP status of a failed control plane call, or 0.
func httpStatus(err error) int {
	var s interface{ HTTPStatus() int }
	if errors.As(err, &s) {
		return s.HTTPStatus()
	}
	return 0
}

func (m *Mount) pendingJobs() []pendingJob {
	m.stMu.Lock()
	defer m.stMu.Unlock()
	return append([]pendingJob(nil), m.st.PendingJobs...)
}

// jobsSweepEvery spaces sweepJobs: one head read per queued job.
var jobsSweepEvery = time.Minute

// sweepJobs drops every queued side commit the control plane no longer
// holds pending: merged, unknown to it (or not this mount's), or given up.
// settleJobs stops at the oldest job still pending or parked, and every job
// behind it stayed listed, however long ago it landed: a closed mount kept
// its state and reported tens of merges outstanding that were all done.
// Nothing is resubmitted here, so a parked job is still followed in order
// by settleJobs, and it alone keeps the mount unsettled. Callers hold
// commitMu.
func (m *Mount) sweepJobs(ctx context.Context) int {
	cp := m.d.cfg.CP
	if cp == nil {
		return 0
	}
	n := 0
	for _, j := range m.pendingJobs() {
		if m.d.handoff.Load() || m.stopping() {
			return n
		}
		hr, err := cp.AwaitHead(ctx, m.st.MountID, j.JobID, 0)
		switch {
		case err != nil && ctx.Err() != nil:
			return n
		case err != nil:
			// Not known (yet): a job only just queued may not be readable
			// where this read landed. Only an older one is taken as gone.
			if st := httpStatus(err); (st == 404 || st == 403) && jobOlderThan(j.JobID, jobUnknownAfter) {
				m.dropJob(j.JobID)
				n++
			}
		case hr.JobState == "done":
			m.dropJob(j.JobID)
			n++
		case hr.JobState == "failed" && hr.JobGivenUp:
			why := hr.JobError
			if why == "" {
				why = "merge failed"
			}
			_ = m.abandonJobQuietly(j, why+"; the control plane gave the merge up")
			n++
		case hr.JobState == "failed" && hr.JobSupersededBy != nil:
			m.adoptResubmission(j, *hr.JobSupersededBy)
			n++
		}
	}
	return n
}

// jobUnknownAfter is how old a job must be before sweepJobs takes the
// control plane not knowing it as the job being gone.
const jobUnknownAfter = time.Minute

// jobOlderThan reports whether job id (prefix_<ulid>) was minted more than
// d ago. An id whose time cannot be read is not.
func jobOlderThan(id string, d time.Duration) bool {
	_, u, ok := strings.Cut(id, "_")
	if !ok || len(u) != 26 {
		return false
	}
	var ms uint64
	for _, ch := range strings.ToUpper(u[:10]) {
		i := strings.IndexRune(crockford, ch)
		if i < 0 {
			return false
		}
		ms = ms<<5 | uint64(i)
	}
	return time.Since(time.UnixMilli(int64(ms))) > d
}

// stopping reports whether the commit loop was told to stop.
func (m *Mount) stopping() bool {
	select {
	case <-m.stopCh:
		return true
	default:
		return false
	}
}

// adoptResubmission takes up a resubmission of failed that the mount made
// but never heard the answer to (the control plane says by carries its
// changes): by's job replaces failed's, and when the mount's base is still
// the image it resubmitted, by is its base, as resubmit records it.
func (m *Mount) adoptResubmission(failed pendingJob, by SupersededBy) {
	m.stMu.Lock()
	defer m.stMu.Unlock()
	kept := m.st.PendingJobs[:0]
	have := false
	for _, j := range m.st.PendingJobs {
		if j.JobID == by.JobID {
			have = true
		}
		if j.JobID != failed.JobID {
			kept = append(kept, j)
		}
	}
	m.st.PendingJobs = kept
	if by.ImageSha != "" && by.ImageSha == m.st.BaseRef.ImageSha && m.st.BaseRef.SubPath == "" && holdsCommit(by.CommitID, m.st.BaseRef.CommitID) {
		m.st.BaseCommitID = by.CommitID
		m.st.BaseRef.CommitID = by.CommitID
		m.st.LastCommitID = by.CommitID
	}
	if by.JobID != "" && !have {
		origin := failed.Origin
		if origin == "" {
			origin = failed.CommitID
		}
		m.st.PendingJobs = append([]pendingJob{{JobID: by.JobID, CommitID: by.CommitID, BaseID: failed.BaseID, Resubmits: failed.Resubmits + 1, Origin: origin}}, m.st.PendingJobs...)
	}
	_ = m.saveStateLocked()
	log.Printf("[vold] %s merge job %s was resubmitted as %s (job %q); following that", m.key(), failed.JobID, by.CommitID, by.JobID)
}

func (m *Mount) dropJob(jobID string) {
	m.stMu.Lock()
	defer m.stMu.Unlock()
	kept := m.st.PendingJobs[:0]
	for _, j := range m.st.PendingJobs {
		if j.JobID != jobID {
			kept = append(kept, j)
		}
	}
	m.st.PendingJobs = kept
	_ = m.saveStateLocked()
}

// settleJobs follows this mount's queued side commits, oldest first, until
// each has been merged into head (wait) or until the first one still pending
// (!wait). A job the control plane parked as failed is resubmitted: its
// changes are in no head, and the mount's base has moved past them, so no
// later commit of the mount would carry them again. res is the commit that
// asked; when its own job lands, res becomes that merge's result. Callers
// hold commitMu, except a waiter (wait), which follows only the jobs in
// only (and their resubmissions) and takes commitMu just to resubmit.
func (m *Mount) settleJobs(ctx context.Context, res CommitResult, wait bool, only ...map[string]bool) (CommitResult, error) {
	cp := m.d.cfg.CP
	out := res
	waitFor := 30 * time.Second
	if !wait {
		waitFor = 0
	}
	var mine map[string]bool
	if len(only) > 0 {
		mine = only[0]
	}
	pending := func() (pendingJob, bool) {
		for _, j := range m.pendingJobs() {
			if mine == nil || mine[j.JobID] {
				return j, true
			}
		}
		return pendingJob{}, false
	}
	for {
		j, ok := pending()
		if !ok || cp == nil {
			return out, nil
		}
		hr, err := cp.AwaitHead(ctx, m.st.MountID, j.JobID, waitFor)
		if err != nil {
			if ctx.Err() != nil {
				return out, ctx.Err()
			}
			if st := httpStatus(err); st == 404 || st == 403 {
				// The control plane does not know the job (or not as this
				// mount's): nothing to wait for.
				log.Printf("[vold] %s merge job %s: %v; no longer waiting on it", m.key(), j.JobID, err)
				m.dropJob(j.JobID)
				continue
			}
			if !wait {
				return out, nil
			}
			time.Sleep(time.Second)
			continue
		}
		switch hr.JobState {
		case "done":
			m.dropJob(j.JobID)
			if j.JobID == res.MergeJobID || res.Outcome == "noop" || res.Outcome == "merged" {
				out.CommitID = j.CommitID
				out.MergeJobID = j.JobID
				out.Outcome = "merged"
				out.HeadCommitID = hr.Head.CommitID
				if hr.Head.ImageSha != "" {
					out.HeadRef = ptr(hr.Head)
				}
				out.Overwritten, out.Skipped, out.OverwrittenCount = []Overwrite{}, []Overwrite{}, 0
				if hr.JobResult != nil {
					out.Overwritten = hr.JobResult.Overwritten
					out.Skipped = hr.JobResult.Skipped
					out.OverwrittenCount = hr.JobResult.OverwrittenCount
				}
				if out.Overwritten == nil {
					out.Overwritten = []Overwrite{}
				}
				if out.Skipped == nil {
					out.Skipped = []Overwrite{}
				}
			}
		case "failed":
			why := hr.JobError
			if why == "" {
				why = "merge failed"
			}
			if hr.JobGivenUp {
				// Given up on the control plane: a resubmission would land
				// what an operator abandoned (or blocks that are gone).
				_ = m.abandonJobQuietly(j, why+"; the control plane gave the merge up")
				continue
			}
			if by := hr.JobSupersededBy; by != nil {
				// Already resubmitted (the answer was lost): follow that.
				m.adoptResubmission(j, *by)
				if mine != nil && by.JobID != "" {
					mine[by.JobID] = true
				}
				if res.MergeJobID == j.JobID {
					res.MergeJobID = by.JobID
				}
				continue
			}
			if mine != nil {
				// A waiter outside commitMu: resubmit under it, unless the
				// loop (or another waiter) did meanwhile.
				m.commitMu.Lock()
				still := false
				for _, x := range m.pendingJobs() {
					still = still || x.JobID == j.JobID
				}
				if !still {
					m.commitMu.Unlock()
					// Resubmitted by someone else: follow every job left
					// (the new one is among them).
					for _, x := range m.pendingJobs() {
						mine[x.JobID] = true
					}
					continue
				}
			}
			nj, err := m.resubmit(ctx, j, why)
			if mine != nil {
				m.commitMu.Unlock()
				if nj != "" {
					mine[nj] = true
				}
			}
			if err != nil {
				return out, err
			}
			if res.MergeJobID == j.JobID {
				res.MergeJobID = nj
			}
		default:
			if !wait {
				return out, nil
			}
		}
	}
}

// resubmit sends the mount's current base image again as a new side commit
// based where the failed one was, so the merge carries the failed commit's
// changes (and everything the mount committed after it) to head. Entries
// keep their vids, so whatever a later job already landed is not applied
// twice. The commit says which it resubmits (stats.resubmit_of); the control
// plane names that commit and the mount's other unmerged ones to the merge
// as the new one's own (ownCommits), or every file of it would read as a
// copy, and the gateway fails the job if the origin is not among them. It
// returns the new job ("" when the commit landed at once).
//
// Only an image that holds the failed commit is sent: the base must be the
// failed commit or a later commit of the mount. A resubmission supersedes
// the parked job, so one that held less (an image the mount was given
// before that commit) would replace the side commit with part of it.
func (m *Mount) resubmit(ctx context.Context, failed pendingJob, why string) (string, error) {
	if m.reopened.Load() {
		return "", ErrClosed // the reopen's Mount follows the job
	}
	st := m.snapshotState()
	tags := map[string]string{"mountId": st.MountID, "volumeId": st.VolumeID, "jobId": failed.JobID, "commitId": failed.CommitID}
	if failed.Resubmits >= maxResubmits || m.d.cfg.Objects == nil {
		return "", m.abandonJob(failed, why)
	}
	ref := st.BaseRef
	if ref.SubPath != "" || ref.ImageSha == "" {
		m.dropJob(failed.JobID)
		return "", nil // the base is not a commit of this mount: nothing of it to resend
	}
	if !holdsCommit(ref.CommitID, failed.CommitID) {
		// Left parked (and alerting) on the control plane, whole: an admin
		// retry can still land it.
		return "", m.abandonJob(failed, fmt.Sprintf("%s; the mount's image %s predates side commit %s, so a resubmission would carry part of it", why, ref.CommitID, failed.CommitID))
	}
	cp := m.d.cfg.CP
	newID := NewID("vc")
	// A job is often parked because one of these very objects is damaged.
	// Copied as is, the resubmission would be a second broken commit (and
	// supersede the parked one, so no repair plus admin retry could land
	// it). Both are read and checked first; on a mismatch nothing is
	// written and the job waits, parked and alerting on the CP, until the
	// object is repaired or the job is retried by hand.
	files := map[string][]byte{}
	for _, name := range []string{"image.json", "index.bin"} {
		b, err := m.d.cfg.Objects.GetRefFile(ctx, st.OrgID, st.VolumeID, ref, name)
		if errors.Is(err, fs.ErrNotExist) {
			// Neither S3 nor the control plane holds the image any more:
			// nothing can ever resend it, and retrying every 10 s pinned the
			// mount and its overlays for good. Quietly only when the volume
			// is known deleted (and purged); a live volume's mount losing its
			// own base image is retention gone wrong, and its side commit is
			// data that will not reach head: an operator must hear of it.
			gave := fmt.Sprintf("%s; its image %s is gone", why, name)
			if m.volGone.Load() || strings.Contains(why, "volume was deleted") {
				return "", m.abandonJobQuietly(failed, gave)
			}
			return "", m.abandonJob(failed, gave)
		}
		if err != nil {
			return "", fmt.Errorf("resubmit %s: read %s: %w", failed.CommitID, name, err)
		}
		want := ref.ImageSha
		if name == "index.bin" {
			want = ref.IndexSha
		}
		if got := sum(b).String(); got != want {
			return "", fmt.Errorf("resubmit %s: stored %s hashes to %s, want %s; not resending a damaged copy", failed.CommitID, name, got, want)
		}
		files[name] = b
	}
	for _, name := range []string{"image.json", "index.bin"} {
		if err := m.d.cfg.Objects.PutCommitFile(ctx, st.OrgID, st.VolumeID, newID, name, files[name]); err != nil {
			return "", fmt.Errorf("resubmit %s: write %s: %w", failed.CommitID, name, err)
		}
	}
	in, err := cp.BeginIntent(ctx, IntentReq{VolumeID: st.VolumeID, MountID: st.MountID, CommitID: newID, BaseCommitID: failed.BaseID, Generation: st.Generation})
	if err != nil {
		if volumeGone(err) {
			return "", m.dropVolumeGoneJobs(err)
		}
		return "", fmt.Errorf("resubmit %s: begin intent: %w", failed.CommitID, err)
	}
	origin := failed.Origin
	if origin == "" {
		origin = failed.CommitID
	}
	resp, err := cp.SubmitCommit(ctx, CommitReq{VolumeID: st.VolumeID, MountID: st.MountID, CommitID: newID, IntentID: in.IntentID,
		BaseCommitID: failed.BaseID, SubPath: st.SubPath, ImageSha: ref.ImageSha, IndexSha: ref.IndexSha, SizeBytes: ref.SizeBytes,
		LogicalBytes: st.LastLogical, FileCount: st.LastFiles, Generation: st.Generation, Stats: CommitStats{ResubmitOf: origin}})
	if err != nil {
		if volumeGone(err) {
			return "", m.dropVolumeGoneJobs(err)
		}
		return "", fmt.Errorf("resubmit %s: submit: %w", failed.CommitID, err)
	}
	log.Printf("[vold] %s merge job %s failed (%s); resubmitted side commit %s as %s: %s", m.key(), failed.JobID, why, failed.CommitID, newID, resp.Outcome)
	m.d.alert("vold.merge_resubmitted", fmt.Errorf("volume merge job failed; the mount resubmitted its changes: %s", why), tags)
	m.stMu.Lock()
	kept := m.st.PendingJobs[:0]
	for _, j := range m.st.PendingJobs {
		if j.JobID != failed.JobID {
			kept = append(kept, j)
		}
	}
	m.st.PendingJobs = kept
	if resp.Outcome != "noop" {
		m.st.BaseCommitID = newID
		m.st.BaseRef.CommitID = newID
		m.st.LastCommitID = newID
	}
	if resp.Outcome == "queued" && resp.MergeJobID != "" {
		m.st.PendingJobs = append([]pendingJob{{JobID: resp.MergeJobID, CommitID: newID, BaseID: failed.BaseID, Resubmits: failed.Resubmits + 1, Origin: origin}}, m.st.PendingJobs...)
	}
	_ = m.saveStateLocked()
	m.stMu.Unlock()
	// The head CAS finished the intent: nothing to release.
	return resp.MergeJobID, nil
}

// holdsCommit reports whether the mount's image at commit ref holds what its
// commit side wrote: ref is side, or a commit made after it (commit ids are
// ULIDs, whose text sorts in the order they were made).
func holdsCommit(ref, side string) bool {
	if ref == side {
		return true
	}
	a, okA := strings.CutPrefix(ref, "vc_")
	b, okB := strings.CutPrefix(side, "vc_")
	if !okA || !okB || len(a) != 26 || len(b) != 26 {
		return true // not ids this can order: as before
	}
	return strings.ToUpper(a) > strings.ToUpper(b)
}

// abandonJob gives up on a side commit that cannot be merged: it stays in
// the volume history (when it is still there), not on head.
func (m *Mount) abandonJob(failed pendingJob, why string) error {
	return m.giveUpJob(failed, why, true)
}

// abandonJobQuietly gives up on a side commit whose volume is gone: there is
// no head left to land on, so nothing is lost and nobody is paged.
func (m *Mount) abandonJobQuietly(failed pendingJob, why string) error {
	return m.giveUpJob(failed, why, false)
}

func (m *Mount) giveUpJob(failed pendingJob, why string, page bool) error {
	st := m.snapshotState()
	tags := map[string]string{"mountId": st.MountID, "volumeId": st.VolumeID, "jobId": failed.JobID, "commitId": failed.CommitID}
	err := fmt.Errorf("vold: side commit %s of mount %s could not be merged (%s); it stays in the volume history, not on head", failed.CommitID, st.MountID, why)
	m.dropJob(failed.JobID)
	m.noteFailure(err)
	if page {
		m.d.alert("vold.merge_abandoned", err, tags)
	} else {
		log.Printf("[vold] %v", err)
	}
	go func() {
		rctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		m.report(rctx)
	}()
	return &CodedError{Code: "commit_failed", Msg: err.Error(), Retryable: false}
}

// dropVolumeGoneJobs drops every queued side commit of a mount whose volume
// the control plane deleted (404 volume_not_found): none of them has a head
// to land on, ever. Resubmitted every 10 s, they kept the closed mount, its
// overlays and its state on the host for good.
func (m *Mount) dropVolumeGoneJobs(cause error) error {
	st := m.snapshotState()
	m.stMu.Lock()
	n := len(m.st.PendingJobs)
	m.st.PendingJobs = nil
	_ = m.saveStateLocked()
	m.stMu.Unlock()
	err := fmt.Errorf("volume %s was deleted; %d queued side commit(s) of mount %s generation %d are dropped: %w", st.VolumeID, n, st.MountID, st.Generation, cause)
	m.d.alert("vold.mount_dropped", err, map[string]string{"mountId": st.MountID, "volumeId": st.VolumeID, "generation": fmt.Sprint(st.Generation)})
	return &CodedError{Code: "volume_not_found", Msg: err.Error(), Retryable: false}
}

func (m *Mount) snapshotState() mountState {
	m.stMu.Lock()
	defer m.stMu.Unlock()
	st := m.st
	st.Epochs = append([]epochRec(nil), m.st.Epochs...)
	return st
}

// setEpochState records an epoch's state. Uploading is kept in memory only:
// recovery treats it exactly like frozen, so it is not worth an fsync.
func (m *Mount) setEpochState(id int, state string) {
	m.stMu.Lock()
	defer m.stMu.Unlock()
	changed := false
	for i := range m.st.Epochs {
		if m.st.Epochs[i].E == id && m.st.Epochs[i].State != state {
			m.st.Epochs[i].State = state
			changed = true
		}
	}
	if changed && state != epUploading {
		_ = m.saveStateLocked()
	}
}

// noteFailure records a failed commit; after unflushedReportAfter the mount
// is reported unflushed, and after unflushedAlertAfter it alerts.
func (m *Mount) noteFailure(err error) {
	s := err.Error()
	m.lastErr.Store(&s)
	m.failedAt.Store(monoclock.Now())
	m.stMu.Lock()
	if m.st.UnflushedAt.IsZero() {
		m.st.UnflushedAt = time.Now()
		_ = m.saveStateLocked()
	}
	since := time.Since(m.st.UnflushedAt)
	m.stMu.Unlock()
	log.Printf("[vold] %s commit failed (%s unflushed): %v", m.key(), since.Round(time.Second), err)
	tooLarge := treeTooLarge(err)
	first := tooLarge && m.tooLarge.CompareAndSwap(false, true)
	if first {
		// No retry fixes this on its own: say so now, once, not after 15
		// minutes and every hour.
		st := m.snapshotState()
		m.d.alert("vold.mount_tree_too_large", fmt.Errorf("a volume mount's folder tree is too large to save; its changes are not saved until the tree shrinks: %w", err),
			map[string]string{"mountId": st.MountID, "volumeId": st.VolumeID, "generation": fmt.Sprint(st.Generation), "lastCommitId": st.LastCommitID})
	}
	if hostDiskFull(err) && m.diskFull.CompareAndSwap(false, true) {
		// Neither does this: only freeing host disk does. Said once, and the
		// mount is reported degraded now (its report carries the code).
		first = true
		st := m.snapshotState()
		m.d.alert("vold.mount_host_disk_full", fmt.Errorf("a volume mount can not open its next epoch: the host disk can not hold its files with the reserve left free; its changes are not saved until space is freed: %w", err),
			map[string]string{"mountId": st.MountID, "volumeId": st.VolumeID, "generation": fmt.Sprint(st.Generation), "lastCommitId": st.LastCommitID, "dir": m.dir})
	}
	m.noteUnflushed(since, err, first, tooLarge)
}

// noteRunning records a commit try that started at start and has not ended:
// the mount is unflushed since then. A try runs until commitCap now, so
// waiting for it to fail held off the unflushed report and the alert by up
// to that long; this keeps them on the schedule a failed try sets.
func (m *Mount) noteRunning(start time.Time) {
	m.stMu.Lock()
	if m.st.LastCommitAt.After(start) {
		m.stMu.Unlock()
		return // it landed while this was due
	}
	if m.st.UnflushedAt.IsZero() || m.st.UnflushedAt.After(start) {
		m.st.UnflushedAt = start
		_ = m.saveStateLocked()
	}
	since := time.Since(m.st.UnflushedAt)
	m.stMu.Unlock()
	err := fmt.Errorf("vold: commit still running after %s", time.Since(start).Round(time.Second))
	if m.lastErr.Load() == nil {
		s := err.Error()
		m.lastErr.Store(&s)
	}
	log.Printf("[vold] %s %v (%s unflushed)", m.key(), err, since.Round(time.Second))
	m.noteUnflushed(since, err, false, false)
}

// Past unflushedReportAfter an unflushed mount is reported to the control
// plane; past unflushedAlertAfter it alerts.
var (
	unflushedReportAfter = time.Minute
	unflushedAlertAfter  = 15 * time.Minute
)

func (m *Mount) noteUnflushed(since time.Duration, err error, first, tooLarge bool) {
	if since > unflushedReportAfter || first {
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			m.report(ctx)
		}()
	}
	if since > unflushedAlertAfter && !tooLarge && !m.volGone.Load() {
		// One alert an hour per mount, under a message that does not change
		// with the duration, so it groups instead of paging per retry.
		now := monoclock.Now()
		if last := m.lastAlert.Load(); now-last > int64(time.Hour) && m.lastAlert.CompareAndSwap(last, now) {
			m.d.alert("vold.mount_unflushed", fmt.Errorf("volume mount unflushed for over 15 minutes: %w", err),
				map[string]string{"mountId": m.st.MountID, "volumeId": m.st.VolumeID, "generation": fmt.Sprint(m.st.Generation),
					"unflushedFor": since.Round(time.Minute).String()})
		}
	}
}

// watchTry calls noteRunning every commitStall while the try that started at
// start runs. The returned func stops it and waits for a note in progress.
func (m *Mount) watchTry(start time.Time) func() {
	stop, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		t := time.NewTicker(commitStall)
		defer t.Stop()
		for {
			select {
			case <-stop:
				return
			case <-t.C:
				m.noteRunning(start)
			}
		}
	}()
	return func() {
		close(stop)
		<-done
	}
}

// alert reports a condition an operator must see.
func (d *Daemon) alert(where string, err error, tags map[string]string) {
	if d.cfg.Alert != nil {
		if tags == nil {
			tags = map[string]string{}
		}
		tags["where"] = where
		d.cfg.Alert(err, tags)
		return
	}
	log.Printf("[vold] ALERT %s: %v %v", where, err, tags)
}

// warn reports a condition worth a line, not a page (Config.Warn).
func (d *Daemon) warn(where string, err error, tags map[string]string) {
	if d.cfg.Warn == nil {
		d.alert(where, err, tags)
		return
	}
	if tags == nil {
		tags = map[string]string{}
	}
	tags["where"] = where
	d.cfg.Warn(err, tags)
}

// reportLost tells the control plane that a host restart took a mount's
// uncommitted data (the volume is its last commit), retrying for a while:
// the daemon recovers before the network or the control plane may be up.
func (d *Daemon) reportLost(mountID string, gen int) {
	d.reportEnd(mountID, gen, MountReport{State: "lost", Generation: gen, Error: "the host restarted; uncommitted data is gone"})
}

// reportEnd sends a report that ends a mount the daemon does not serve
// (lost), retrying for a while as reportLost does. It reports whether the
// control plane is done with it: it took the report, refused it for good, or
// there is no control plane to tell.
func (d *Daemon) reportEnd(mountID string, gen int, r MountReport) bool {
	return d.reportEndUnless(mountID, gen, r, nil)
}

// reportEndUnless is reportEnd that stops before any attempt for which
// moot says the report no longer applies.
func (d *Daemon) reportEndUnless(mountID string, gen int, r MountReport, moot func() bool) bool {
	if d.cfg.CP == nil {
		return true
	}
	for i := 0; i < 60; i++ {
		if moot != nil && moot() {
			return true
		}
		ctx, cancel := context.WithTimeout(d.ctx, 15*time.Second)
		err := d.cfg.CP.ReportMount(ctx, mountID, r)
		cancel()
		if err == nil {
			return true
		}
		if st := httpStatus(err); st >= 400 && st < 500 && st != 408 && st != 429 {
			// Refused for good (the row is no longer this host's): there is
			// nothing left to tell.
			log.Printf("[vold] %s/g%d: report %s refused: %v", mountID, gen, r.State, err)
			return true
		}
		if d.ctx.Err() != nil {
			return false
		}
		select {
		case <-d.ctx.Done():
			return false
		case <-time.After(10 * time.Second):
		}
	}
	log.Printf("[vold] %s/g%d: could not report the mount %s", mountID, gen, r.State)
	return false
}

// retireReporting retires a closed mount the daemon ends with no caller
// left to report it (its commit loop settled it, its volume was deleted, or
// the close's caller gave up), and tells the control plane how it ended.
// Without that report the row stayed unflushed for good: nothing else ends
// it, and an unflushed row refuses every new writer of its volume.
func (m *Mount) retireReporting() {
	r, ok := m.endReport()
	if !m.d.retire(m) || !ok {
		return
	}
	id, key := m.st.MountID, m.key()
	go m.d.reportEndUnless(id, r.Generation, r, func() bool {
		// A new mount of the same generation (a resume on this host)
		// reports for itself: this one's end would park it.
		m.d.mu.Lock()
		defer m.d.mu.Unlock()
		cur := m.d.mounts[key]
		return cur != nil && cur != m
	})
}

// endReport is the report that ends a closed read/write mount as it stands
// before it is retired: unmounted when everything it held landed, failed
// when its writes were dropped (its volume was deleted, or nothing could
// save them). ok is false when nothing is to be reported: no control plane,
// a mount still open or read-only, one a reopen took over, or one fenced
// (the row is another generation's, which ignores this one's reports).
func (m *Mount) endReport() (MountReport, bool) {
	if m.d.cfg.CP == nil || !m.closed.Load() || m.reopened.Load() || m.superseded.Load() || m.fenced.Load() {
		return MountReport{}, false
	}
	st := m.snapshotState()
	if st.ReadOnly {
		return MountReport{}, false
	}
	r := MountReport{Generation: st.Generation, LastCommitID: st.LastCommitID}
	if !st.LastCommitAt.IsZero() {
		r.LastCommitAt = st.LastCommitAt.UTC().Format(time.RFC3339Nano)
	}
	switch {
	case m.volGone.Load():
		r.State, r.Code, r.Error = "failed", VolumeDeletedCode, m.Dropped()
		if r.Error == "" {
			r.Error = ErrVolumeDeleted.Msg
		}
	case m.journalLost.Load():
		r.State, r.Code, r.Error = "failed", JournalUnreplayableCode, m.Dropped()
	case m.settled():
		r.State = "unmounted"
	default:
		r.State, r.Error = "failed", "the mount closed with writes no commit saved; they were dropped"
	}
	if len(r.Error) > 1000 {
		r.Error = r.Error[:1000]
	}
	return r, true
}

// closedReportRetry spaces the attempts of reportClosed, within
// closedReportBudget. (Variables for tests.)
var (
	closedReportRetry  = []time.Duration{2 * time.Second, 5 * time.Second}
	closedReportBudget = 30 * time.Second
)

// reportClosed is report for a closed mount whose commit landed (or whose
// empty epoch merged down). Nothing else tells the control plane that its
// drain is done (the host-agent closed it and moved on), and lost, the row
// stays unflushed for good: the volume's
// delete refuses it and the next start waits on it. So a control plane that
// is down or failing (5xx, timeout, connection) is asked again; a refusal
// (4xx) is final. Each attempt reports the mount as it stands then.
func (m *Mount) reportClosed() {
	delays, end := closedReportRetry, time.Now().Add(closedReportBudget)
	for i := 0; ; i++ {
		dl := time.Now().Add(10 * time.Second)
		if dl.After(end) {
			dl = end
		}
		ctx, cancel := context.WithDeadline(context.Background(), dl)
		err := m.report(ctx)
		cancel()
		if err == nil || i >= len(delays) || (httpStatus(err) > 0 && httpStatus(err) < 500) ||
			time.Until(end) <= delays[i] {
			return
		}
		time.Sleep(delays[i])
	}
}

// report tells the control plane where the mount stands. Reports go one at a
// time, each reading the mount when it is sent, so the last to land is never
// older than one before it.
func (m *Mount) report(ctx context.Context) error {
	if m.d.cfg.CP == nil || m.reopened.Load() {
		return nil
	}
	m.reportMu.Lock()
	defer m.reportMu.Unlock()
	if m.reopened.Load() {
		return nil
	}
	s := m.Stats()
	r := MountReport{DirtyBytes: s.DirtyBytes, LastCommitID: s.LastCommitID, Error: s.LastError, Generation: s.Generation}
	if m.tooLarge.Load() {
		r.Code = TreeTooLargeCode
		r.Error = treeTooLargeMsg + ": " + r.Error
	} else if m.diskFull.Load() {
		r.Code = HostDiskFullCode
		r.Error = hostDiskFullMsg + ": " + r.Error
	} else if e := m.oldestFrozen(); e != nil && e.unreplayable.Load() != nil {
		// Degraded: a crash-consistent save waits for a later one to carry
		// its writes (unreplayable.go).
		r.Code = JournalUnreplayableCode
	}
	if m.volGone.Load() {
		// Nothing it holds can land: the row ends (failed), so the control
		// plane neither counts it unflushed nor remounts it at a start.
		r.State, r.Code = "failed", VolumeDeletedCode
	}
	if len(r.Error) > 1000 {
		r.Error = r.Error[:1000]
	}
	if !s.LastCommitAt.IsZero() {
		r.LastCommitAt = s.LastCommitAt.UTC().Format(time.RFC3339Nano)
	}
	switch {
	case r.State != "":
	case s.Unflushed && (m.tooLarge.Load() || m.diskFull.Load()) && !s.Closed:
		// Degraded, still attached: the error says so, and the mount stays
		// one an API commit (the way out once the guest shrank the tree)
		// is taken for.
		r.State = "mounted"
	case s.Unflushed:
		r.State = "unflushed"
	case s.Closed && !s.Clean:
		// A landing that leaves frozen epochs still queued: the device is
		// closed but its data is not all saved. Reported unmounted, the row
		// ended and the volume read as settled (and could be deleted) under
		// the uploads still running. The landing of the last one reports
		// unmounted.
		r.State = "unflushed"
	case s.Closed:
		r.State = "unmounted"
		// Clean: what is left is thaw noise no commit takes. The control
		// plane reads a closed mount that still holds bytes as unflushed.
		r.DirtyBytes = 0
	default:
		r.State = "mounted"
		if s.Clean {
			// The superblock bookkeeping of the last thaw, which no commit
			// takes (onlyThawNoise): reported, it read as unsaved bytes
			// that never drain, and a commit asked for them answers noop.
			r.DirtyBytes = 0
		}
	}
	err := m.d.cfg.CP.ReportMount(ctx, m.st.MountID, r)
	if err != nil {
		log.Printf("[vold] %s report %s: %v", m.key(), r.State, err)
	}
	return err
}

// ---- cadence ----

func (m *Mount) startLoop() {
	m.takeAdoptStash()
	m.runLoop()
}

// runLoop starts the commit loop.
func (m *Mount) runLoop() {
	m.stopCh = make(chan struct{})
	m.stopOnce = &sync.Once{}
	m.loopDone = make(chan struct{})
	go m.loop()
}

func (m *Mount) closeStop() { m.stopOnce.Do(func() { close(m.stopCh) }) }

func (m *Mount) stopLoop() {
	m.closeStop()
	<-m.loopDone
}

// checkCleanAPI can confirm a no-op during the minimum interval. Never
// infer that from a clean device alone: the guest may still be writing to
// its page cache. A page written back by Sync goes through the normal paced
// commit. No failure of this optional check is a commit failure.
func (m *Mount) checkCleanAPI(until time.Time, waiters []*commitWaiter) (CommitResult, bool) {
	for _, w := range waiters {
		if w.opts.Reason != "api" || w.opts.ahead != nil || w.opts.NoFreeze || w.opts.Unmounted {
			return CommitResult{}, false
		}
	}
	g, ok := m.d.guest().(GuestSyncer)
	if !ok || !m.guestHas(GuestSyncCap) || !m.guestHas(GuestCap) || !m.commitMu.TryLock() {
		return CommitResult{}, false
	}
	defer m.commitMu.Unlock()
	if !m.switchMu.TryLock() {
		return CommitResult{}, false
	}
	defer m.switchMu.Unlock()
	if !m.freezeMu.TryLock() {
		return CommitResult{}, false
	}
	defer m.freezeMu.Unlock()
	eligible := func() bool {
		return !m.cutBlocked() && !m.closed.Load() && !m.reopened.Load() && !m.gone.Load() &&
			!m.volGone.Load() && m.unwritable() == nil && !m.tooLarge.Load() && m.oldestFrozen() == nil &&
			!m.carrierWanted(time.Now().UnixNano()) && m.activeClean(true)
	}
	if !eligible() {
		return CommitResult{}, false
	}
	// Do not hold up the next save or a stop for a slow guest.
	ctx, cancel := context.WithDeadline(m.d.ctx, until)
	defer cancel()
	ctx, stop := context.WithTimeout(ctx, 250*time.Millisecond)
	defer stop()
	if err := g.Sync(ctx, m.st.SandboxID, m.device.Serial); err != nil || ctx.Err() != nil || !eligible() {
		return CommitResult{}, false
	}
	base := m.BaseRef()
	return CommitResult{CommitID: base.CommitID, Outcome: "noop", HeadCommitID: base.CommitID, Ref: &base, Overwritten: []Overwrite{}, Skipped: []Overwrite{}}, true
}

// loop is the per-mount commit scheduler. One commit runs at a time; flushes,
// explicit requests and the background timer all coalesce into it.
//
//   - background: policy.backgroundMs after the mount first went dirty
//     since the last commit started, so a burst of writes lands in one
//     commit and an explicit commit right after it does not queue behind a
//     background commit of half of it;
//   - flush: at max(now+flushDebounce, lastStart+minInterval), which makes
//     `sync` commit within about 25 ms when idle (a burst of flushes still
//     lands in one commit). A guest FLUSH (not a probe or a merge landing),
//     on a mount with flush pacing enabled and no backpressure, also
//     waits until the guest has run unfrozen for as long as the last freeze
//     held it (flushPaceUntil, at most the background interval); waiters and
//     the background cadence ignore that;
//   - explicit: as soon as minInterval allows (waiting, never failing);
//   - failed epochs retry with backoff 1 s, 2 s, ... capped at 30 s.
//
// defaultFlushDebounce is how long a guest FLUSH waits for more before its commit.
const defaultFlushDebounce = 25 * time.Millisecond

// flushDebounce is the mount's debounce: the policy's when it sets one.
func (m *Mount) flushDebounce() time.Duration {
	if ms := m.st.Policy.FlushDebounceMs; ms > 0 {
		return min(time.Duration(ms)*time.Millisecond, time.Second)
	}
	return defaultFlushDebounce
}

func (m *Mount) loop() {
	defer close(m.loopDone)
	if m.st.ReadOnly {
		m.viewLoop()
		return
	}
	paceFlush := !m.st.Policy.DriveLog || os.Getenv("PT_VOL_DRIVE_FLUSH_PACING") == "1"
	stop := m.stopCh // startLoop sets it before this loop starts, and again only after it ends
	var (
		lastStart  time.Time
		dirtySince time.Time
		// The last commit that stored something, and when it finished: a
		// waiter whose own run finds nothing left was covered by it.
		lastRes   CommitResult
		lastResAt time.Time
		waiters   []*commitWaiter
		flushAt   time.Time
		// flushPaced: flushAt is a guest FLUSH's, held to flushPaceUntil.
		flushPaced bool
		retryAt    time.Time
		backoff    time.Duration
		// jobsAt is when to look at the mount's queued side commits next.
		jobsAt time.Time
		// probeAt is when a drive-log mount's guest is asked for its
		// unsynced writes next (driveProbeEvery).
		probeAt time.Time
		// What a commit waited for since the device went dirty (the
		// cadence line): a sync's hold, or the mount's merges.
		waitFrom, lastIter time.Time
		heldFor, behindFor time.Duration
		// rpoAt is when the RPO limits were last checked (backpressure.go).
		rpoAt time.Time
	)
	answer := func(batch []*commitWaiter, res CommitResult, err error) {
		for _, w := range batch {
			r := res
			// A commit that finished after this request arrived holds
			// everything the guest wrote before it (the run above froze and
			// found nothing newer): that commit is the answer, not noop.
			// Not for a caller whose epoch was cut ahead: a noop then means
			// its epoch landed in another try (a stop's or a pause's
			// flush), after the last commit stored here, which the base
			// holds and lastRes does not.
			if err == nil && res.Outcome == "noop" && lastResAt.After(w.at) && w.opts.ahead == nil {
				r = lastRes
			}
			// Each waiter hears only of its own command finished.
			r.Finished = nil
			if err == nil && w.opts.CommandID != "" && slices.Contains(res.Finished, w.opts.CommandID) {
				r.Finished = []string{w.opts.CommandID}
			}
			w.done <- commitOutcome{res: r, err: err}
		}
	}
	bgEvery := func() time.Duration {
		if ms := m.st.Policy.BackgroundMs; ms > 0 {
			return time.Duration(ms) * time.Millisecond
		}
		return 5 * time.Second
	}
	minInterval := func() time.Duration { return time.Duration(max(m.st.Policy.MinIntervalMs, 0)) * time.Millisecond }
	// followJobs follows the queued side commits: oldest first, resubmitting
	// a parked one (settleJobs), then, for a closed mount and at most every
	// jobsSweepEvery while one of them holds the rest up, every later one too
	// (sweepJobs). Not for an open one: a sync's merge wait follows its own
	// jobs and takes each one's result as it lands.
	var sweepAt time.Time
	followJobs := func(now time.Time) {
		if len(m.pendingJobs()) == 0 {
			return
		}
		ctx, cancel := context.WithTimeout(m.d.ctx, 2*time.Minute)
		defer cancel()
		m.commitMu.Lock()
		defer m.commitMu.Unlock()
		if _, err := m.settleJobs(ctx, CommitResult{}, false); err != nil {
			log.Printf("[vold] %s queued side commits: %v", m.key(), err)
		}
		if m.closed.Load() && len(m.pendingJobs()) > 1 && now.After(sweepAt) {
			sweepAt = now.Add(jobsSweepEvery)
			if n := m.sweepJobs(ctx); n > 0 {
				log.Printf("[vold] %s: %d queued side commit(s) behind an unsettled one had landed or were given up; no longer followed", m.key(), n)
			}
		}
	}
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	var flushWake <-chan time.Time
	for {
		select {
		case <-m.stopCh:
			for _, w := range waiters {
				w.done <- commitOutcome{err: ErrClosed}
			}
			return
		case <-m.d.ctx.Done():
			return
		case w := <-m.commitCh:
			waiters = append(waiters, w)
		case <-m.flushCh:
			at := time.Now().Add(m.flushDebounce())
			if next := lastStart.Add(minInterval()); next.After(at) {
				at = next
			}
			// Only a guest FLUSH is paced (flushPaceUntil); a merge landing or a
			// probe wakes the loop without it. A wake while a paced FLUSH
			// commit is pending is paced too: signalGuestFlush sets the flag
			// before it sends, so the wake before this one may have taken the
			// flag of this one's FLUSH, and unpaced it would pull that commit
			// in to the debounce, freezing the guest again right after a thaw.
			guest := m.guestFlush.Swap(false)
			// The Drive log gap below starts before the freeze. A slow
			// freeze can use up the entire gap while writers are blocked.
			// Give them the same recovery time after thaw on Drive.
			if (guest || flushPaced) && paceFlush && !m.bp.Load() {
				if p := m.flushPaceUntil(bgEvery()); p.After(at) {
					at = p
				}
				flushPaced = true
			}
			if next := lastStart.Add(m.driveLogFlushGap()); m.st.Policy.DriveLog && next.After(at) {
				at = next
			}
			if flushAt.IsZero() || at.Before(flushAt) {
				flushAt = at
				// The tick is too coarse for the debounce: wake at flushAt.
				flushWake = time.After(time.Until(flushAt))
			}
		case <-flushWake:
			flushWake = nil
		case <-tick.C:
		}
		// Every caller already queued counts in this pass: one that queued
		// during the try that just ended (its epoch cut ahead of it) is
		// answered next, not after a cadence try the tick would start.
		for queued := true; queued; {
			select {
			case w := <-m.commitCh:
				waiters = append(waiters, w)
			default:
				queued = false
			}
		}
		if m.d.handoff.Load() {
			// The daemon is handing off (Daemon.Handoff): no commit starts
			// any more. The next daemon commits what is left.
			for _, w := range waiters {
				w.done <- commitOutcome{err: ErrHandingOff}
			}
			return
		}
		now := time.Now()
		ls := m.ls.Load()
		pending := len(ls.frozen) > 0
		if !waitFrom.IsZero() {
			if dt := now.Sub(lastIter); m.held(now) {
				heldFor += dt
			} else if m.mergeBehind() {
				behindFor += dt
			}
		}
		lastIter = now
		if now.Sub(rpoAt) >= rpoCheckEvery {
			rpoAt = now
			m.rpoCheck(now)
		}
		activeDirty := ls.active != nil && !ls.active.bm.empty()
		// A thaw rewrites the superblock, so every commit leaves that unit
		// behind in the new epoch. Only more than that is worth a commit.
		realDirty := activeDirty && !m.activeClean(true)
		if !realDirty {
			dirtySince = time.Time{}
		} else if dirtySince.IsZero() {
			dirtySince = now
		}
		if realDirty && waitFrom.IsZero() {
			waitFrom = now
		}
		// Settled here, not by a landing (its queued side commits followed
		// to head): no landing report said it is done, so it says so as it
		// retires. Not while a Close is still stopping the device: that
		// close retires it, and its caller (or, gone, the close) reports.
		if m.closed.Load() && len(waiters) == 0 && m.settled() {
			if !m.closeMu.TryLock() {
				continue
			}
			m.closeStop()
			m.retireReporting()
			m.closeMu.Unlock()
			return
		}
		if m.fenced.Load() {
			for _, w := range waiters {
				w.done <- commitOutcome{err: ErrFenced}
			}
			waiters = nil
			if m.closed.Load() {
				m.closeStop()
				m.d.retire(m)
				return
			}
			continue
		}
		if m.volGone.Load() {
			// The volume was deleted under this open mount: the guest keeps
			// its device (and the overlays behind it) until it closes, but
			// nothing is committed, retried or resubmitted any more.
			for _, w := range waiters {
				w.done <- commitOutcome{err: ErrVolumeDeleted}
			}
			waiters = nil
			if m.closed.Load() {
				m.closeStop()
				m.retireReporting()
				return
			}
			continue
		}
		if m.closed.Load() && now.After(jobsAt) {
			// A closed mount is retired only once its side commits are on
			// head (settled, above): they are followed here, whatever else
			// the loop does, or a commit due on every pass would keep the
			// mount, and its count of queued merges, on the host for good.
			jobsAt = now.Add(10 * time.Second)
			followJobs(now)
		}
		if m.st.Policy.DriveLog && !m.closed.Load() && len(m.pendingJobs()) > 0 {
			// A drive-log mount's flush gap follows its merges
			// (driveLogFlushGap): its oldest one is followed as it lands.
			m.awaitOldestJob()
		}
		due := false
		reason := "background"
		o := CommitOpts{NoFreeze: m.closed.Load()}
		switch {
		case m.tooLarge.Load() && now.Before(retryAt) && !anyExplicit(waiters):
			// Backing off a tree too large to index: only an explicit
			// commit (the API, a pull, a detach or stop) tries before
			// retryAt. A sync's waiter is answered now, not held for minutes.
			// A closed mount backs off the same way: it keeps its writes and
			// retries (a host whose index budget was raised saves them).
			for _, w := range waiters {
				w.done <- commitOutcome{err: ErrTreeTooLarge}
			}
			waiters = nil
		case m.held(now):
			// A sync is writing into the guest; the waiters keep.
		case len(waiters) > 0 && (now.After(lastStart.Add(minInterval())) || anyFinal(waiters)):
			due, reason = true, waiters[0].opts.Reason
			for _, w := range waiters {
				if w.opts.explicit() || w.opts.syncsGuest() && !(CommitOpts{Reason: reason}).syncsGuest() {
					reason = w.opts.Reason
				}
				o.NoFreeze = o.NoFreeze || w.opts.NoFreeze
				o.Unmounted = o.Unmounted || w.opts.Unmounted
			}
			o.ahead = aheadOf(waiters)
		case m.closed.Load() && m.tooLarge.Load():
			// Closed and past its backoff: try again. The writes are never
			// dropped for want of an index (see Close).
			due, reason = true, "close"
		case pending && !retryAt.IsZero() && now.After(retryAt):
			due, reason = true, "retry"
		case pending && retryAt.IsZero():
			due, reason = true, "pending"
		case m.closed.Load() && realDirty:
			// The VM is down and nothing else will write: what the device
			// still holds is committed now, not at the cadence (a start
			// elsewhere waits for it).
			due, reason = true, "close"
		case realDirty && m.mergeBehind():
			// A drive mount's own commits are paced by their merges: the
			// next one waits for an earlier one to land (what the guest
			// writes meanwhile goes in it). Committing at the cadence
			// regardless queued merges faster than the volume's merge runs
			// them, and every mount's sync waited behind that queue.
			m.awaitOldestJob()
		case !flushAt.IsZero() && now.After(flushAt) && realDirty:
			due, reason = true, "flush"
		case realDirty && now.After(dirtySince.Add(bgEvery())) && now.After(lastStart.Add(minInterval())):
			due = true
		case !realDirty && !pending && !m.closed.Load() && !m.mergeBehind() && now.After(m.carrierAt) &&
			now.After(lastStart.Add(bgEvery())) && m.carrierWanted(now.Add(-bgEvery()).UnixNano()):
			// A copy placed a while ago that no commit has settled: the
			// guest may have removed it in an epoch already committed, and
			// a clean device commits nothing. A carrier looks (runCommit).
			m.carrierAt = now.Add(bgEvery())
			due = true
		}
		if !due && m.st.Policy.EarlyCleanCommit && len(waiters) > 0 && !waiters[0].checkedClean && !realDirty && !pending && now.Before(lastStart.Add(minInterval())) {
			waiters[0].checkedClean = true
			if res, ok := m.checkCleanAPI(lastStart.Add(minInterval()), waiters); ok {
				answer(waiters, res, nil)
				waiters = nil
				continue
			}
		}
		if !due {
			if !flushAt.IsZero() && !activeDirty {
				flushAt, flushPaced = time.Time{}, false
			}
			if len(waiters) > 0 && flushWake == nil {
				// A caller held back only by the minimum interval: wake when
				// it lapses, not on the next tick.
				flushWake = time.After(time.Until(lastStart.Add(minInterval())))
			}
			if m.st.Policy.DriveLog && !realDirty && !m.held(now) && !m.closed.Load() && now.After(probeAt) {
				probeAt = now.Add(driveProbeEvery)
				m.probeGuest()
			}
			if now.After(jobsAt) {
				// A side commit the control plane parked is resubmitted here
				// even when nobody waits for it.
				jobsAt = now.Add(10 * time.Second)
				followJobs(now)
			}
			continue
		}
		o.Reason = reason
		prevStart := lastStart
		lastStart = now
		dirtySince = time.Time{}
		flushAt, flushPaced = time.Time{}, false
		batch := waiters
		waiters = nil
		for _, w := range batch {
			// At most commandIDsMax: the rest are completed by host-agent.
			if w.opts.CommandID != "" && len(o.commandIDs) < commandIDsMax && !slices.Contains(o.commandIDs, w.opts.CommandID) {
				o.commandIDs = append(o.commandIDs, w.opts.CommandID)
			}
		}
		scope := retryScope{stop: stop, waited: len(batch) > 0, yield: len(batch) == 0}
		ctx, cancel := m.d.commitCtx(withRetryScope(m.d.lane(m.d.ctx, "c/"+m.key()), scope))
		unwatch := m.watchTry(now)
		checking := m.rpoCheckDuring()
		res, err := m.runCommit(ctx, o)
		checking()
		unwatch()
		err = commitCause(ctx, err)
		cancel()
		if !waitFrom.IsZero() && m.st.Drive && cadenceWorthLogging(heldFor, behindFor, time.Since(now), res.Outcome, err) {
			log.Printf("[perf] vold %s cadence %s: dirty=%s held=%s behind=%s commit=%s %s", m.key(), reason,
				now.Sub(waitFrom).Round(time.Millisecond), heldFor.Round(time.Millisecond), behindFor.Round(time.Millisecond),
				time.Since(now).Round(time.Millisecond), res.Outcome)
		}
		waitFrom, heldFor, behindFor = time.Time{}, 0, 0
		if err != nil {
			if hostDiskFull(err) {
				backoff = min(max(2*backoff, diskFullBackoffMin), diskFullBackoffMax)
			} else {
				backoff = commitBackoff(backoff, treeTooLarge(err))
			}
			wait := backoff
			if walkBusy(err) {
				// Commits refused together would retry together.
				wait += rand.N(backoff/2 + 1)
			}
			retryAt = time.Now().Add(wait)
			log.Printf("[vold] %s %s commit: %v (retry in %s)", m.key(), reason, err, wait.Round(time.Millisecond))
		} else {
			backoff, retryAt = 0, time.Time{}
		}
		if err == nil && res.Outcome != "noop" {
			lastRes, lastResAt = res, time.Now()
		}
		if err == nil && res.Outcome == "noop" {
			// The minimum interval paces commits that store something; a
			// noop stored nothing, so the next caller need not wait for it.
			lastStart = prevStart
		}
		answer(batch, res, err)
		if err == nil && m.closed.Load() && m.settled() {
			m.closeStop()
			m.d.retire(m)
			return
		}
		if err != nil && mountFenced(err) {
			// The control plane moved this mount to another generation (a
			// root disk started on another host while this one was cut
			// off, a sandbox restored or migrated away and then moved
			// again). Nothing this generation holds can ever land: stop
			// committing, and fail the guest's writes and flushes from
			// here on (handle). Once the device is closed (the stale reap
			// kills the VM and closes it) the overlays go; the control
			// plane is told what went with them, for the volume's owner.
			if m.markFenced() {
				st := m.snapshotState()
				bytes, blocks := m.unsavedFootprint()
				since := st.LastCommitID
				if since == "" {
					since = st.BaseCommitID
				}
				m.d.alert("vold.mount_fenced", fmt.Errorf("mount %s generation %d of volume %s was fenced; %d bytes in %d blocks unsaved since commit %s are dropped: %w", st.MountID, st.Generation, st.VolumeID, bytes, blocks, since, err),
					map[string]string{"mountId": st.MountID, "volumeId": st.VolumeID, "generation": fmt.Sprint(st.Generation)})
				go m.d.reportEnd(st.MountID, st.Generation, MountReport{
					State: "lost", Code: "mount_fenced", Generation: st.Generation,
					DirtyBytes: bytes, DroppedBlocks: blocks, LastCommitID: since,
					Error: fmt.Sprintf("generation %d was fenced: %v", st.Generation, err),
				})
			}
			if m.closed.Load() {
				m.closeStop()
				m.d.retire(m)
				return
			}
		}
		if err != nil && m.closed.Load() && treeTooLarge(err) && m.stranded.CompareAndSwap(false, true) {
			// The VM is gone and the tree still cannot be indexed. The
			// writes stay here (they are the only copy) and the commit keeps
			// retrying at the backoff; the control plane holds the mount
			// unflushed, so the sandbox's next start waits for them rather
			// than boot without them. Said once, loudly: an operator raises
			// the walk budget (PT_VOL_WALK_MAX_MIB) or rescues them.
			st := m.snapshotState()
			m.d.alert("vold.mount_stranded", fmt.Errorf("a closed volume mount holds writes no commit can save (tree too large to index); they are kept on this host and retried: %w", err),
				map[string]string{"mountId": st.MountID, "volumeId": st.VolumeID, "generation": fmt.Sprint(st.Generation), "lastCommitId": st.LastCommitID, "dir": m.dir})
			go func() {
				rctx, rcancel := context.WithTimeout(context.Background(), 10*time.Second)
				defer rcancel()
				m.report(rctx)
			}()
		}
		if err != nil && m.closed.Load() && volumeGone(err) {
			// The control plane deleted the volume: this closed mount's data
			// has nowhere to land, ever. Retrying kept its overlays on disk,
			// its intent open (which holds back the org's block sweep) and
			// paged every hour.
			st := m.snapshotState()
			m.d.alert("vold.mount_dropped", fmt.Errorf("volume %s was deleted; the unflushed data of mount %s generation %d is dropped: %w", st.VolumeID, st.MountID, st.Generation, err),
				map[string]string{"mountId": st.MountID, "volumeId": st.VolumeID, "generation": fmt.Sprint(st.Generation)})
			m.d.dropKept(st.VolumeID)
			m.volGone.Store(true) // its end report says the data was dropped
			m.closeStop()
			m.retireReporting()
			return
		}
		if err != nil && volumeDeleted(err) && m.volGone.CompareAndSwap(false, true) {
			// The same answer for a mount whose VM still runs (a sandbox
			// created while its volume was being deleted). The device stays
			// open for the guest, so the closed case above never fires: it
			// retried every 30 s and paged every hour for as long as the
			// sandbox lived. Said once; the gate above stops the commits and
			// retires the mount when its device closes.
			m.markVolumeGone(err)
		}
	}
}

// markVolumeGone records, once, that the control plane deleted the volume of
// this still-open mount: an alert, its queued side commits dropped (none has
// a head to land on), and a report so the control plane's row carries why.
func (m *Mount) markVolumeGone(cause error) {
	st := m.snapshotState()
	m.stMu.Lock()
	n := len(m.st.PendingJobs)
	m.st.PendingJobs = nil
	_ = m.saveStateLocked()
	m.stMu.Unlock()
	err := fmt.Errorf("volume %s was deleted while mount %s generation %d was attached; its writes since the last commit (and %d queued side commit(s)) can no longer be saved and it stops committing: %w",
		st.VolumeID, st.MountID, st.Generation, n, cause)
	msg := err.Error()
	m.lastErr.Store(&msg)
	m.dropped.Store(&msg)
	m.d.alert("vold.mount_volume_deleted", err, map[string]string{"mountId": st.MountID, "volumeId": st.VolumeID, "generation": fmt.Sprint(st.Generation)})
	m.d.dropKept(st.VolumeID)
	go func() {
		rctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		m.report(rctx)
	}()
}

// TreeTooLargeCode classifies a mount whose folder tree is too large to index.
const TreeTooLargeCode = "tree_too_large"

// VolumeDeletedCode classifies a mount whose volume was deleted while it was
// attached: its writes since the last commit can no longer be saved.
const VolumeDeletedCode = "volume_deleted"

const treeTooLargeMsg = "tree_too_large: degraded: the folder tree is too large to save; changes since the last commit are not saved (delete files to recover)"

const hostDiskFullMsg = HostDiskFullCode + ": degraded: the host disk can not hold the next epoch's files with its reserve left free; changes since the last commit are not saved until space is freed on the host"

// A commit refused for a full host disk retries from diskFullBackoffMin,
// doubling to diskFullBackoffMax: each try costs one statfs and allocates
// nothing, and the first after space is freed lands. Vars for tests.
var (
	diskFullBackoffMin = 30 * time.Second
	diskFullBackoffMax = 5 * time.Minute
)

// ErrTreeTooLarge answers a sync's commit while the mount backs off.
var ErrTreeTooLarge = coded(TreeTooLargeCode, "the volume's folder tree is too large to save")

// treeTooLarge reports a commit the index refused because the folder tree is
// too large to walk (volimg.ErrWalkTooLarge, whose text crosses the index).
func treeTooLarge(err error) bool {
	return err != nil && (errors.Is(err, ErrTreeTooLarge) || strings.Contains(err.Error(), "too large to index"))
}

// walkBusy reports a commit refused for the host's commit memory, which
// its other commits hold now (volimg.ErrWalkBusy, whose text crosses the
// index).
func walkBusy(err error) bool {
	return err != nil && strings.Contains(err.Error(), "no memory to spare")
}

// cadenceWorthLogging says whether a drive commit's cadence line adds to its
// commit line: something held or kept it behind, it took a second or more,
// or it was not a plain fast commit. On prod a routine one is held=0s
// behind=0s commit=130-240ms, about 10 a minute on a busy host.
func cadenceWorthLogging(held, behind, commit time.Duration, outcome string, err error) bool {
	return err != nil || held > 0 || behind > 0 || commit >= time.Second || outcome != "fast"
}

// commitBackoff is the wait before retrying a failed commit: up to 30 s,
// or, for a tree too large to index (which only the guest deleting files
// fixes), 30 s doubling to 15 minutes.
// tooLargeBackoffMin is the first wait of a tree too large to index (a var
// for the test that waits out a closed mount's retry).
var tooLargeBackoffMin = 30 * time.Second

func commitBackoff(prev time.Duration, tooLarge bool) time.Duration {
	if tooLarge {
		return min(max(2*prev, tooLargeBackoffMin), 15*time.Minute)
	}
	return min(max(2*prev, time.Second), 30*time.Second)
}

func anyExplicit(ws []*commitWaiter) bool {
	for _, w := range ws {
		if w.opts.explicit() {
			return true
		}
	}
	return false
}

// Dropped is the warning of a close that dropped unsaveable changes, or "".
func (m *Mount) Dropped() string {
	if p := m.dropped.Load(); p != nil {
		return *p
	}
	return ""
}

// volumeGone reports a control plane answer that the mount's volume no
// longer exists (404 volume_not_found).
func volumeGone(err error) bool {
	return strings.Contains(err.Error(), `"volume_not_found"`)
}

// volumeDeleted is volumeGone narrowed to the answers that say the volume
// itself is gone: its row soft-deleted ("volume was deleted": the intent and
// the commit) or removed ("volume not found"). It leaves out the other
// volume_not_found replies ("volume has no head", "the pinned commit of this
// mount is gone"), which do not mean the volume was deleted; a live mount
// stops committing for good only on this.
func volumeDeleted(err error) bool {
	if err == nil || !volumeGone(err) {
		return false
	}
	s := err.Error()
	return strings.Contains(s, "volume was deleted") || strings.Contains(s, "volume not found")
}

// anyFinal: a stop or a detach is waiting. The minimum interval paces the
// cadence and the API; it never holds up a sandbox's stop.
func anyFinal(ws []*commitWaiter) bool {
	for _, w := range ws {
		if w.opts.Reason == "final" {
			return true
		}
	}
	return false
}

// mountFenced reports a control plane answer that this generation of a
// mount is no longer its writer (409 mount_fenced).
func mountFenced(err error) bool {
	return err != nil && strings.Contains(err.Error(), `"mount_fenced"`)
}

// Fenced reports whether the control plane fenced this mount generation.
func (m *Mount) Fenced() bool { return m.fenced.Load() }

// markFenced fences this mount generation, in memory and in state.json, so a
// restarted daemon keeps refusing its flushes and commits instead of
// learning it again from the control plane (and alerting again). It reports
// whether this call fenced it.
func (m *Mount) markFenced() bool {
	if !m.fenced.CompareAndSwap(false, true) {
		return false
	}
	m.stMu.Lock()
	m.st.Fenced = true
	if err := m.saveStateLocked(); err != nil && !errors.Is(err, ErrClosed) {
		log.Printf("[vold] %s: persist the fence: %v (held in memory)", m.key(), err)
	}
	m.stMu.Unlock()
	return true
}

// unsavedFootprint is what this mount holds that no commit took: the bytes
// (4 KiB units written or zeroed) and the 1 MiB blocks of its open and frozen
// epochs, each counted once however many epochs wrote it.
func (m *Mount) unsavedFootprint() (bytes, blocks int64) {
	ls := m.acquire()
	defer m.release(ls)
	eps := append([]*epoch(nil), ls.frozen...)
	if ls.active != nil {
		eps = append(eps, ls.active)
	}
	touched := map[int64]struct{}{}
	for _, e := range eps {
		for _, blk := range e.bm.dirtyBlocks() {
			touched[blk] = struct{}{}
		}
	}
	var units int64
	for blk := range touched {
		for u := blk * unitsPerBlock; u < (blk+1)*unitsPerBlock; u += 64 {
			var v uint64
			for _, e := range eps {
				if blk >= e.bm.nBlocks {
					continue
				}
				if wp, zp := e.bm.words(u); wp != nil {
					v |= atomic.LoadUint64(wp) | atomic.LoadUint64(zp)
				}
			}
			units += int64(popcount(v))
		}
	}
	blocks = int64(len(touched))
	return units * UnitSize, blocks
}

// unwritable is why a flush or a commit of this mount must not run: a
// memory fault fenced it, or the control plane did. nil when neither.
func (m *Mount) unwritable() error {
	if m.faulted.Load() {
		return errMountFaulted
	}
	if m.fenced.Load() {
		return ErrFenced
	}
	return nil
}

// explicit reports whether a caller asked for this commit (API, helper, pull,
// final) rather than the cadence noticing dirty data.
func (o CommitOpts) explicit() bool {
	switch o.Reason {
	case "api", "helper", "pull", "final":
		return true
	}
	return false
}

// syncsGuest reports whether the commit must hold what the guest wrote up to
// now, page cache included, even when the device looks clean: an explicit
// one, and a drive sync's. The sync diffs from it, and the copies its
// previous pass renamed in moments ago can still sit only in the guest's
// page cache (a rename reaches the device with the guest's next journal
// commit). Answered with the older base, the next pass read those copies as
// the guest's own changes, kept them, and reported the mount at head with
// an older version of the files.
func (o CommitOpts) syncsGuest() bool {
	return o.explicit() || o.Reason == "sync"
}

// activeClean reports whether the active epoch holds nothing to commit. With
// noise set, a lone superblock write (a freeze or thaw) does not count.
func (m *Mount) activeClean(noise bool) bool {
	ls := m.acquire()
	defer m.release(ls)
	a := ls.active
	return a == nil || a.bm.empty() || (noise && m.onlyThawNoise())
}

// onlyThawNoise reports whether the active epoch holds nothing but the
// bookkeeping ext4 writes with no file changing: the superblock (unit 0),
// rewritten by every freeze, thaw, mount and unmount, the journal
// superblock, and the journal transactions that log only the superblock,
// which a writable mount makes the first time anything opens a file on it
// (journalLogsOnlySuper). Committing that alone would make a commit out of
// every mount and every thaw, and a detach that commits nothing would wait
// for it.
//
// A superblock, written in place or logged, counts only while it differs
// from the committed one in bookkeeping fields alone (ext4SuperBookkeeping):
// an error the guest's ext4 recorded, a feature or a label is a change.
//
// Such an epoch stays in the overlay while the mount is open, and the next
// real write commits it with that write. A close of a mount holding nothing
// else drops it: it changed nothing.
func (m *Mount) onlyThawNoise() bool {
	ls := m.acquire()
	defer m.release(ls)
	return m.thawNoiseIn(ls)
}

// thawNoiseIn is onlyThawNoise for the active epoch of ls (held).
func (m *Mount) thawNoiseIn(ls *layerSet) bool {
	e := ls.active
	if e == nil {
		return false
	}
	n := e.bm.setUnits.Load()
	if n == 0 || n > bookkeepingMaxUnits {
		return false
	}
	units := map[int64][]byte{}
	for _, blk := range e.bm.dirtyBlocks() {
		for u := blk * unitsPerBlock; u < (blk+1)*unitsPerBlock; u++ {
			switch st := e.bm.state(u); {
			case st == unitNone:
			case st != unitWritten:
				return false
			default:
				b := make([]byte, UnitSize)
				if _, err := e.ovl.ReadAt(b, u*UnitSize); err != nil {
					return false
				}
				units[u] = b
			}
		}
	}
	ref, err := m.committedSuper(ls)
	if err != nil {
		return false
	}
	if sb, ok := units[0]; ok {
		if !ext4SuperBookkeepingOnly(ref, sb) {
			return false
		}
		delete(units, 0)
	}
	return journalLogsOnlySuper(units, ref)
}

// superRef is block 0's first unit as the layers under an active epoch
// have it: base and below (the newest frozen epoch, nil: none) say which.
type superRef struct {
	base  *ImageMap
	below *epoch
	b     []byte
}

// committedSuper reads unit 0 under ls's active epoch, once per layer set
// beneath it.
func (m *Mount) committedSuper(ls *layerSet) ([]byte, error) {
	var below *epoch
	if len(ls.frozen) > 0 {
		below = ls.frozen[0]
	}
	if r := m.superRef.Load(); r != nil && r.base == ls.base && r.below == below {
		return r.b, nil
	}
	ctx, cancel := context.WithTimeout(m.d.ctx, 10*time.Second)
	defer cancel()
	b := make([]byte, UnitSize)
	if err := ls.readAt(ctx, commitReader{m}, b, 0, true); err != nil {
		return nil, err
	}
	m.superRef.Store(&superRef{base: ls.base, below: below, b: b})
	return b, nil
}

// bookkeepingMaxUnits bounds the units onlyThawNoise reads: a mount's
// bookkeeping is about five (superblock, journal superblock, descriptor, the
// superblock's copy, commit).
const bookkeepingMaxUnits = 16

// isClean reports whether nothing is left to commit. The superblock write of
// the last thaw alone does not count: the committed image is the frozen one.
func (m *Mount) isClean() bool {
	ls := m.acquire()
	defer m.release(ls)
	return len(ls.frozen) == 0 && (ls.active == nil || ls.active.bm.empty() || m.onlyThawNoise())
}

// settled reports whether a closed mount has nothing left to do: nothing to
// commit, and no side commit of its own still to follow to head.
func (m *Mount) settled() bool { return m.isClean() && len(m.pendingJobs()) == 0 }

// makeDurable writes a closed mount's overlays, bitmaps, base and state to
// stable storage and marks it Synced. Its epochs no longer need a VM, only
// the object store, so they must outlive a reboot (Recover keeps them).
func (m *Mount) makeDurable() error {
	if m.superseded.Load() {
		return ErrClosed // the directory is a reopen's Mount's
	}
	ls := m.acquire()
	defer m.release(ls)
	eps := append([]*epoch(nil), ls.frozen...)
	if ls.active != nil {
		eps = append(eps, ls.active)
	}
	for _, e := range eps {
		if err := e.ovl.Sync(); err != nil {
			return err
		}
		if err := e.bm.sync(); err != nil {
			return err
		}
		if e.rp() != nil {
			if err := e.rp().f.Sync(); err != nil {
				return err
			}
		}
	}
	m.baseMu.Lock()
	m.baseGen.Add(1) // any write still queued behind a commit is older
	err := writeBase(m.dir, ls.base, m.BaseRef().ImageSha, true)
	m.baseOnDisk = nil
	if err == nil {
		m.baseOnDisk = ls.base
	} else if errors.Is(err, errBasePartial) {
		err = nil // the tag says to reopen the base from its image
	}
	m.baseMu.Unlock()
	if err != nil {
		return err
	}
	m.stMu.Lock()
	defer m.stMu.Unlock()
	m.st.Synced = true
	b, err := json.MarshalIndent(&m.st, "", " ")
	if err != nil {
		return err
	}
	return writeFileSynced(filepath.Join(m.dir, "state.json"), b)
}

// Close stops the device. A clean (or discarded) mount's state is removed;
// a dirty one keeps its overlays and its commit loop until it flushes.
func (m *Mount) Close(ctx context.Context, o CloseOpts) error {
	m.closeMu.Lock()
	defer m.closeMu.Unlock()
	if m.reopened.Load() {
		// A reopen holds the generation: its directory is not this Mount's
		// to retire.
		return ErrClosed
	}
	// A mount whose tree is too large to index keeps its overlays through
	// the close like any other dirty mount: they are the only copy of the
	// guest's last writes. (They used to be dropped here, and a stop lost a
	// development box's 14.6 GB of unsaved work, 2026-10-27.) The commit
	// loop retries at the tree-too-large backoff, the control plane holds
	// the mount unflushed, and only an explicit discard drops them.
	if o.Discard && !m.closed.Load() {
		// Stop the commit loop before the mount reads as closed: a closed
		// mount is never held, so a flush left by the guest unmount's
		// writeback would otherwise commit the writes being discarded while
		// the device stops. A commit already running finishes first.
		m.stopLoop()
	}
	if m.closed.Swap(true) {
		if o.Discard && m.st.LocalWrites {
			// A view kept for a resume that will not come.
			m.stopLoop()
			m.d.retire(m)
		}
		return nil
	}
	m.closeTrace()
	var err error
	if m.dev != nil {
		err = m.d.stopMountDevice(m, m.dev)
		m.dev = nil
	}
	if m.device.NodePath != "" {
		_ = os.Remove(m.device.NodePath)
	}
	m.stMu.Lock()
	m.markClosedLocked()
	m.stMu.Unlock()
	m.unwedgeClosed()
	if o.KeepView && m.st.LocalWrites && !o.Discard {
		// Durable like any closed overlay, so a reboot of this host keeps it
		// for the resume too. Its loop drops it once the sandbox is gone.
		if serr := m.makeDurable(); serr != nil {
			log.Printf("[vold] %s make the kept view durable: %v", m.key(), serr)
		}
		return err
	}
	if o.Discard || m.st.ReadOnly || m.settled() || m.volGone.Load() {
		// A mount whose volume was deleted has nothing left to save.
		m.stopLoop()
		if !o.Discard && ctx.Err() != nil {
			// The caller gave up before the close finished (a device that
			// took minutes to stop under a wedged VM): the answer it would
			// have reported never reaches it, and the row stayed unflushed
			// for good, refusing every new writer of the volume (prod
			// 2026-10-29). The daemon tells the control plane itself.
			m.retireReporting()
			return err
		}
		m.d.retire(m)
		return err
	}
	// Dirty, or clean with side commits still to follow to head: either way
	// the mount outlives its VM, so its state must outlive a reboot too.
	if serr := m.makeDurable(); serr != nil {
		log.Printf("[vold] %s make overlays durable: %v (a host reboot would lose them)", m.key(), serr)
	}
	if !m.isClean() {
		log.Printf("[vold] %s closed with uncommitted data; it keeps retrying its commit", m.key())
	}
	return err
}

// markClosedLocked records the close. Synced is cleared first: the overlays
// hold whatever the guest wrote since they were last made durable, and a
// reboot must not adopt them as durable until makeDurable says so again.
// Callers hold stMu.
func (m *Mount) markClosedLocked() {
	m.st.Closed = true
	m.st.Synced = false
	m.st.DevID = -1
	_ = m.saveStateLocked()
}

// reopenLocked reattaches a closed generation to a new VM. From here on the
// guest writes into the overlays again, so they are no longer durable as of
// the close: Synced goes, and the state says so before any write lands.
// Callers hold stMu.
func (m *Mount) reopenLocked(spec MountSpec) error {
	m.st.Closed = false
	m.st.Synced = false
	m.st.Fenced = false // the new Mount is the generation's writer again, as in memory
	m.st.SandboxID = spec.SandboxID
	m.st.JailDir = spec.JailDir
	m.st.MountPath = spec.MountPath
	m.st.Policy = spec.Policy
	policyApplied(spec.Policy)
	// Synced, not the usual rename: a crash must not find the old state
	// (closed, synced) over overlays the new guest has written into.
	b, err := json.MarshalIndent(&m.st, "", " ")
	if err != nil {
		return err
	}
	return writeFileSynced(filepath.Join(m.dir, "state.json"), b)
}

// retire forgets a mount and removes its state once no reader can reach it.
// A Mount a reopen took over is not retired: the reopen loads its directory,
// whose state holds whatever its last commit landed (retired, the reopen
// found no generation and opened the next one at an older head).
// It reports whether this call retired it.
func (d *Daemon) retire(m *Mount) bool {
	d.mu.Lock()
	if m.reopened.Load() || m.gone.Load() {
		d.mu.Unlock()
		return false
	}
	m.gone.Store(true)
	m.stashAdopt()
	m.dropFlushHead()
	m.dropFlushChain()
	if d.mounts[m.key()] == m {
		delete(d.mounts, m.key())
	}
	d.mu.Unlock()
	d.retireOnce(m)
	return true
}

func (d *Daemon) retireOnce(m *Mount) {
	m.releaseStaged(0, true)
	m.lsMu.Lock()
	cur := m.ls.Load()
	m.publish(&layerSet{base: cur.base})
	m.lsMu.Unlock()
	// A base.bin write still queued behind the last commit must not land in
	// the directory of a later mount of the same generation.
	m.baseMu.Lock()
	m.baseGen.Add(1)
	m.baseMu.Unlock()
	// Out of the way at once, so a new mount of the same generation can take
	// the directory while readers of this one drain.
	dir := m.dir
	gone := fmt.Sprintf("%s.retired.%d", dir, time.Now().UnixNano())
	if err := os.Rename(dir, gone); err != nil {
		gone = ""
	}
	releaseEpochs(cur.epochs(), (*epoch).close, func() {
		if gone != "" {
			_ = os.RemoveAll(gone)
		}
		removeMountParentIfEmpty(filepath.Dir(dir))
	})
}

// Orphan re-labels a dirty closed mount as an orphan: its sandbox is gone,
// and its remaining commit goes through the merge path like any side commit.
func (m *Mount) Orphan() {
	m.stMu.Lock()
	m.st.Orphan = true
	_ = m.saveStateLocked()
	m.stMu.Unlock()
}

func (d *Daemon) setGuest(g Guest) {
	d.mu.Lock()
	if d.cfg.Guest == nil {
		d.cfg.Guest = g
	}
	d.mu.Unlock()
}

func (d *Daemon) guest() Guest {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.cfg.Guest
}

// dirtyExtents are the ranges this epoch changed: its written and zeroed
// units plus whatever a journal replay rewrote.
func (e *epoch) dirtyExtents() []Extent {
	ex := e.bm.dirtyExtents()
	if e.rp() == nil {
		return ex
	}
	seen := map[int64]bool{}
	for _, x := range ex {
		for u := x.Off / UnitSize; u < (x.Off+x.Len)/UnitSize; u++ {
			seen[u] = true
		}
	}
	for _, u := range e.rp().Units() {
		if !seen[u] {
			ex = append(ex, Extent{Off: u * UnitSize, Len: UnitSize})
		}
	}
	sort.Slice(ex, func(i, j int) bool { return ex[i].Off < ex[j].Off })
	return ex
}

// viewLoop is a read-only mount's loop: there is nothing to commit. A view
// kept closed for a memory resume is dropped once its sandbox's directory is
// gone (the sandbox was deleted or archived), since nothing can resume it.
func (m *Mount) viewLoop() {
	if !m.st.LocalWrites {
		<-m.stopCh
		return
	}
	t := time.NewTicker(time.Minute)
	defer t.Stop()
	for {
		select {
		case <-m.stopCh:
			return
		case <-t.C:
		}
		if !m.closed.Load() || m.reopened.Load() || m.st.JailDir == "" {
			continue
		}
		if _, err := os.Stat(m.st.JailDir); errors.Is(err, os.ErrNotExist) {
			log.Printf("[vold] %s: the kept view's sandbox is gone; dropping it", m.key())
			m.d.retire(m)
			return
		}
	}
}

// flushPaceUntil is the earliest a guest-FLUSH commit may freeze the guest
// again: as long after the last thaw as that freeze held the guest (at most
// max), so a guest that flushes all the time runs unfrozen at least half the
// time. Only the freeze counts, not the upload or the head CAS, which run
// with the guest already thawed.
func (m *Mount) flushPaceUntil(max time.Duration) time.Time {
	p := min(time.Duration(m.lastPause.Load()), max)
	return monoclock.Time(m.lastThaw.Load()).Add(p)
}

// signalGuestFlush wakes the commit loop for a guest FLUSH.
func (m *Mount) signalGuestFlush() {
	m.guestFlush.Store(true)
	select {
	case m.flushCh <- struct{}{}:
	default:
	}
}
