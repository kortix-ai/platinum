package vold

import (
	"context"
	"log"
	"sync"
	"time"
)

// Ack-behind final commit (a stop's flush).
//
// A stop used to wait for the whole final commit: the wave that pins the
// changed blocks on L1 and the L2, then BeginIntent and the head CAS. The
// head CAS is a control plane round trip (or two) that adds nothing to the
// data's safety on this host: once the wave is done, every changed block is
// on L1 and the L2 (the fast ack's two copies), the fast-ack marker and the
// commit's inline metadata are on this host's disk, and the epoch's overlay
// stays until the commit lands. AwaitFlushedBehind answers the stop at that
// point, with the ref the commit will land as (computed here, as the try
// will record it), and the try goes on to its head CAS behind the answer.
//
// The commit is the same try under the same commit id: when it fails after
// the answer the epoch stays frozen and the mount's loop retries it, closed
// or not, across daemon restarts (the close makes the overlay durable), as
// for any final commit that did not land in time. Its landing reports the
// closed mount unmounted, as every closed mount's landing does.
//
// Not every try may answer early. Only a mount whose policy acks fast on
// the L2 and whose wave pinned every changed block there: a wave the L2
// refused (down, full, slow) stored blocks in S3 before the ack instead,
// and such a stop waits for the whole commit as before. So does a stop that
// finds nothing to commit, or whose try fails before its wave is done.

// durableWait is a stop's flush waiting for the try that commits epoch e to
// reach its durable point.
type durableWait struct {
	e    *epoch
	once sync.Once
	ch   chan CommitRef
}

func (w *durableWait) signal(ref CommitRef) {
	w.once.Do(func() { w.ch <- ref })
}

// noteDurable is called by every try right before its head CAS. ok: the
// wave left every changed block on L1 and the L2 (ackBehindOK).
func (m *Mount) noteDurable(e *epoch, ref CommitRef, ok bool) {
	w := m.durableWant.Load()
	if w == nil || w.e != e || !ok {
		return
	}
	w.signal(ref)
}

// ackBehindOK: a try's wave left every changed block on L1 and the L2 (or
// there was none to store), under a policy that acks on those two copies.
// refused is how many blocks L1 or the L2 refused (stored in S3 before the
// ack instead); unpinned how many of a format 2 commit's changed blocks the
// pins did not take.
func ackBehindOK(st mountState, l2 bool, dirty, refused, unpinned int, chunked, useBehind bool) bool {
	if !st.Policy.FastAck || !st.Policy.L2 || !l2 {
		return false
	}
	if dirty == 0 {
		return true
	}
	if refused > 0 || unpinned > 0 {
		return false
	}
	return !chunked || useBehind
}

// landingRef is the ref a commit lands as: its own, or the base's when the
// control plane will answer noop (an image and index equal to the base's:
// commits.ts submitCommit).
func landingRef(st mountState, ref CommitRef) CommitRef {
	if st.SubPath == "" && ref.ImageSha == st.BaseRef.ImageSha && (ref.IndexSha == st.BaseRef.IndexSha || ref.IndexSha == "") {
		return st.BaseRef
	}
	return ref
}

// AwaitFlushedBehind is AwaitFlushed for a stop that may be answered before
// the head CAS: once the newest frozen epoch (the pause's) is durable on L1
// and the L2, it answers Outcome "landing" with the ref the commit lands as,
// and the commit goes on behind the answer. Whichever try commits that
// epoch answers: the loop's, already under way when the stop came, or the
// one this call starts. Epochs older than it land first, as always (its
// commit is built on theirs). Anything else is AwaitFlushed's answer.
func (m *Mount) AwaitFlushedBehind(ctx context.Context) (CommitResult, error) {
	if m.st.ReadOnly || m.d.handoff.Load() {
		return m.AwaitFlushed(ctx)
	}
	ls := m.ls.Load()
	if len(ls.frozen) == 0 {
		return m.AwaitFlushed(ctx)
	}
	last := ls.frozen[0]
	w := &durableWait{e: last, ch: make(chan CommitRef, 1)}
	if !m.durableWant.CompareAndSwap(nil, w) {
		// Another stop's flush of this mount waits already: the usual way.
		return m.AwaitFlushed(ctx)
	}
	t0 := time.Now()
	done := make(chan commitOutcome, 1)
	lockCtx, stopLock := context.WithCancel(ctx)
	defer stopLock()
	var ownMu sync.Mutex
	own := false // this call took commitMu: the try is its own
	go func() {
		release := m.yieldRetries()
		err := m.lockCommit(lockCtx)
		release()
		if err != nil {
			m.durableWant.CompareAndSwap(w, nil)
			done <- commitOutcome{err: err}
			return
		}
		ownMu.Lock()
		own = true
		ownMu.Unlock()
		// Detached from the caller: the try goes on after the answer.
		res, err := m.drainLocked(context.Background(), w)
		done <- commitOutcome{res: res, err: err}
	}()
	answer := func(ref CommitRef) (CommitResult, error) {
		m.landingEp.Store(last)
		ownMu.Lock()
		how := "the try already under way"
		if own {
			how = "this flush's try"
		} else {
			// The signal is spent. A lock this call takes after the
			// answer drains what is left in the background.
			m.durableWant.CompareAndSwap(w, nil)
		}
		ownMu.Unlock()
		log.Printf("[vold] %s stop flush: epoch %d (commit %s) durable on L1 and the L2 after %s (%s); its head CAS lands behind the answer",
			m.key(), last.id, last.commitID, time.Since(t0).Round(time.Millisecond), how)
		return CommitResult{CommitID: last.commitID, Outcome: "landing", Overwritten: []Overwrite{}, Skipped: []Overwrite{},
			DurationMs: time.Since(t0).Milliseconds(), Ref: &ref, Landing: true}, nil
	}
	select {
	case ref := <-w.ch:
		return answer(ref)
	case o := <-done:
		select {
		case ref := <-w.ch:
			return answer(ref)
		default:
		}
		return o.res, o.err
	case <-ctx.Done():
		return CommitResult{}, ctx.Err()
	}
}

// drainLocked is AwaitFlushed's body for a caller that took commitMu; it
// releases it. The stop's durable wait w is cleared once the drain ends.
// The drain runs under the daemon's commit deadline, not the caller's.
func (m *Mount) drainLocked(ctx context.Context, w *durableWait) (CommitResult, error) {
	defer m.commitMu.Unlock()
	defer m.durableWant.CompareAndSwap(w, nil)
	if m.d.handoff.Load() {
		return CommitResult{}, ErrHandingOff
	}
	if m.reopened.Load() {
		return CommitResult{}, ErrClosed
	}
	if err := m.unwritable(); err != nil {
		return CommitResult{}, err
	}
	if err := ctx.Err(); err != nil {
		return CommitResult{}, err
	}
	cctx, cancel := m.d.commitCtx(m.d.ctx)
	defer cancel()
	return m.drainFrozen(withRetryScope(cctx, retryScope{waited: true}))
}

// landingCommit is the commit id of the epoch a stop was answered for
// before its head CAS, while that commit has not landed; "" otherwise.
func (m *Mount) landingCommit() string {
	e := m.landingEp.Load()
	if e == nil || e.landed.Load() {
		return ""
	}
	return e.commitID
}
