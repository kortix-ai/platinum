package vold

import (
	"context"
	"encoding/json"
	"fmt"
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

// The commit itself must outlive this host too: its blocks are on the L2, but
// the request that lands it (the image, the index, the inline metadata, the
// pending blocks) was only on this host's disk. So before the stop is
// answered early, the request goes to the L2 as well, pinned like the
// blocks: a landing record. The stop's completion names it, and when this
// host goes silent before its head CAS lands, the control plane has another
// host land it from the record (Daemon.Land, volume.land). A record the L2
// refuses means no early answer: the stop waits for the head CAS as before.

// landingRecord is the head CAS of a stop's final commit, as its host would
// send it, for another host to send instead.
type landingRecord struct {
	OrgID string    `json:"orgId"`
	Req   CommitReq `json:"req"`
}

// LandingRecord names a landing record on the L2: its sha (the record is
// content-addressed, verified like a block) and the node it was put on.
type LandingRecord struct {
	Sha  string `json:"sha"`
	Node string `json:"node,omitempty"`
}

// landingPinFor is how long a landing record stays pinned on the L2: far
// past any silence the control plane waits out before it lands the commit
// elsewhere (volume.land).
var landingPinFor = 24 * time.Hour

// durableWait is a stop's flush waiting for the try that commits epoch e to
// reach its durable point.
type durableWait struct {
	e    *epoch
	once sync.Once
	ch   chan durableAt
}

type durableAt struct {
	ref CommitRef
	rec LandingRecord
}

func (w *durableWait) signal(at durableAt) {
	w.once.Do(func() { w.ch <- at })
}

// armDurable registers a wait on e, the epoch a pause just cut, unless one is
// registered already: the try that commits it pins its landing record and
// leaves its answer for the stop's flush, however early it runs.
func (m *Mount) armDurable(e *epoch) *durableWait {
	w := &durableWait{e: e, ch: make(chan durableAt, 1)}
	if !m.durableWant.CompareAndSwap(nil, w) {
		return nil
	}
	return w
}

// noteDurable is called by every try right before its head CAS, with the
// request it is about to send. ok: the wave left every changed block on L1
// and the L2 (ackBehindOK). A stop waiting on e is answered once the
// request's landing record is pinned on the L2 too.
func (m *Mount) noteDurable(ctx context.Context, e *epoch, ref CommitRef, ok bool, req CommitReq) {
	w := m.durableWant.Load()
	if w == nil || w.e != e || !ok {
		return
	}
	rec, err := m.d.putLandingRecord(ctx, m.org(), req)
	if err != nil {
		log.Printf("[vold] %s commit %s: landing record not on the L2 (%v); the stop waits for the head CAS", m.key(), e.commitID, err)
		return
	}
	w.signal(durableAt{ref: ref, rec: rec})
}

// putLandingRecord pins req on the L2 as a landing record.
func (d *Daemon) putLandingRecord(ctx context.Context, org string, req CommitReq) (LandingRecord, error) {
	if d.l2 == nil || d.l2.c == nil {
		return LandingRecord{}, ErrStoreDisabled
	}
	req.Command = nil // a command is the original host's to finish
	raw, err := json.Marshal(landingRecord{OrgID: org, Req: req})
	if err != nil {
		return LandingRecord{}, err
	}
	sha := sum(raw).String()
	node, err := d.l2.putPinned(ctx, org, sha, raw, time.Now().Add(landingPinFor))
	if err != nil {
		return LandingRecord{}, err
	}
	return LandingRecord{Sha: sha, Node: node}, nil
}

// LandReq asks a host to land another host's stop commit from its landing
// record (volume.land).
type LandReq struct {
	OrgID      string `json:"orgId"`
	VolumeID   string `json:"volumeId"`
	MountID    string `json:"mountId"`
	Generation int    `json:"generation"`
	CommitID   string `json:"commitId"`
	FromHostID string `json:"fromHostId"`
	L2Node     string `json:"l2Node,omitempty"`
	L2Sha      string `json:"l2Sha"`
}

// Land sends the head CAS a silent host never sent: the request is read
// back from the L2 (verified against its sha, and it must be the commit the
// control plane asked for), and submitted for that host (CommitReq.LandFor).
// Its intent is left out: it was the other host's. The control plane
// answers it like that host's own submit, idempotent by commit id.
func (d *Daemon) Land(ctx context.Context, r LandReq) (CommitResp, error) {
	if validSha(r.L2Sha) != nil || r.OrgID == "" || r.CommitID == "" || r.MountID == "" || r.FromHostID == "" {
		return CommitResp{}, fmt.Errorf("vold land: invalid request")
	}
	if d.cfg.CP == nil || d.l2 == nil || d.l2.c == nil {
		return CommitResp{}, &CodedError{Code: "unavailable", Msg: "no regional cache or control plane on this host", Retryable: true}
	}
	raw, err := d.l2.getObjectAt(ctx, r.OrgID, r.L2Sha, r.L2Node)
	if err == nil && sum(raw).String() != r.L2Sha {
		err = fmt.Errorf("landing record %s hashes to %s", r.L2Sha, sum(raw).String())
	}
	if err != nil {
		return CommitResp{}, fmt.Errorf("vold land: read landing record: %w", err)
	}
	var rec landingRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		return CommitResp{}, fmt.Errorf("vold land: landing record: %w", err)
	}
	q := rec.Req
	if rec.OrgID != r.OrgID || q.CommitID != r.CommitID || q.MountID != r.MountID || q.VolumeID != r.VolumeID || q.Generation != r.Generation {
		return CommitResp{}, fmt.Errorf("vold land: landing record %s is not commit %s of mount %s/g%d", r.L2Sha, r.CommitID, r.MountID, r.Generation)
	}
	q.IntentID, q.Command, q.LandFor = "", nil, r.FromHostID
	resp, err := d.cfg.CP.SubmitCommit(ctx, q)
	if err != nil {
		return resp, fmt.Errorf("vold land: submit commit %s: %w", r.CommitID, err)
	}
	log.Printf("[vold] landed commit %s of mount %s/g%d for host %s from its landing record: %s", r.CommitID, r.MountID, r.Generation, r.FromHostID, resp.Outcome)
	return resp, nil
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
	// The pause armed a wait on its epoch (FreezeForPause): the try that
	// commits it may have passed its durable point already, its answer
	// buffered there.
	w := m.durableWant.Load()
	if w == nil || w.e != last {
		w = &durableWait{e: last, ch: make(chan durableAt, 1)}
		if !m.durableWant.CompareAndSwap(nil, w) {
			// Another stop's flush of this mount waits already: the usual way.
			return m.AwaitFlushed(ctx)
		}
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
	answer := func(at durableAt) (CommitResult, error) {
		ref, rec := at.ref, at.rec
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
			DurationMs: time.Since(t0).Milliseconds(), Ref: &ref, Landing: true, LandingRecord: &rec}, nil
	}
	select {
	case at := <-w.ch:
		return answer(at)
	case o := <-done:
		select {
		case at := <-w.ch:
			return answer(at)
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
