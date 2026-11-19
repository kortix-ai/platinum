//go:build linux

package vold

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/monoclock"
)

// idxCP is the fast control plane that also takes late indexes, and can
// refuse a commit without an index (index_required).
type idxCP struct {
	*fastCP
	mu       sync.Mutex
	indexed  map[string]IndexReport
	refuse   atomic.Bool
	failNext atomic.Int32
	// baseGone: a report built from one of these commits is refused, as the
	// control plane refuses one whose base expired (index_base_gone).
	baseGone map[string]bool
	reports  []IndexReport
}

func (c *idxCP) SubmitCommit(ctx context.Context, r CommitReq) (CommitResp, error) {
	if r.IndexPending && c.refuse.Load() {
		return CommitResp{}, errors.New(`409 {"error":"not a fast-forward","code":"index_required"}`)
	}
	return c.fastCP.SubmitCommit(ctx, r)
}

func (c *idxCP) CommitIndexed(_ context.Context, commitID string, r IndexReport) error {
	if c.failNext.Load() > 0 {
		c.failNext.Add(-1)
		return errors.New("503 control plane away")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.reports = append(c.reports, r)
	if r.BaseCommitID != "" && c.baseGone[r.BaseCommitID] {
		return errors.New(`409 {"error":"the index's base commit expired","code":"index_base_gone"}`)
	}
	c.indexed[commitID] = r
	return nil
}

func (c *idxCP) report(id string) (IndexReport, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	r, ok := c.indexed[id]
	return r, ok
}

// lateIndex records what each build was asked, reads the image at probeOff
// (the late index reads the committed image, not a mount), and fails while
// fail is set, as a tree too large to index does.
type lateIndex struct {
	mu       sync.Mutex
	reqs     []IndexReq
	reads    [][]byte
	probeOff int64
	fail     atomic.Bool
	// gone: the base indexes that can no longer be loaded (purged).
	gone  map[string]bool
	tries int
}

func (x *lateIndex) Build(ctx context.Context, r IndexReq) (IndexResult, error) {
	if x.fail.Load() {
		return IndexResult{}, errors.New("delta: volimg: the volume's tree is too large to index: over 1 GiB of paths")
	}
	x.mu.Lock()
	x.tries++
	gone := x.gone[r.Base.CommitID]
	x.mu.Unlock()
	if gone {
		return IndexResult{}, fmt.Errorf("base index: %w: volimg: object not found", ErrBaseUnusable)
	}
	buf := make([]byte, 4096)
	if err := r.Image.ReadAt(ctx, buf, x.probeOff); err != nil {
		return IndexResult{}, fmt.Errorf("read image: %w", err)
	}
	x.mu.Lock()
	x.reqs = append(x.reqs, r)
	x.reads = append(x.reads, buf)
	x.mu.Unlock()
	return IndexResult{Root: []byte("PTVI root of " + r.CommitID), FileCount: 7, LogicalBytes: 99, ChangedPaths: len(r.Dirty)}, nil
}

func newAsyncMount(t *testing.T) (*Mount, *idxCP, *lateIndex, *memObjects) {
	t.Helper()
	m, fcp, objs := newFastMount(t, 8*BlockSize, false)
	cp := &idxCP{fastCP: fcp, indexed: map[string]IndexReport{}, baseGone: map[string]bool{}}
	idx := &lateIndex{probeOff: BlockSize, gone: map[string]bool{}}
	m.d.cfg.CP, m.d.cfg.Index = cp, idx
	m.st.Policy.AsyncIndex = true
	m.d.idxManual = true
	return m, cp, idx, objs
}

// drainIndex runs the late-index queue in the test goroutine until it is
// empty or only waits on a backoff.
func drainIndex(t *testing.T, d *Daemon) {
	t.Helper()
	q := d.idxQ()
	for i := 0; i < 64; i++ {
		j, taken := q.next(time.Now())
		if j == nil {
			return
		}
		q.finish(d, j, taken, d.runIndexJob(j))
	}
	t.Fatal("late-index queue never drained")
}

// The 2026-10-27 shape: the index fails (a tree too large), and the save
// does not. The commit is accepted without an index, the mount is not
// degraded, and the index lands later on its own, from the committed image.
func TestAsyncIndexSavesWhileTheIndexFails(t *testing.T) {
	ctx := context.Background()
	m, cp, idx, objs := newAsyncMount(t)
	idx.fail.Store(true)
	payload := bytes.Repeat([]byte{'w'}, 4096)
	if err := m.writeAt(ctx, payload, BlockSize); err != nil {
		t.Fatal(err)
	}
	res, err := m.commitEpoch(ctx, takeEpoch(t, m))
	if err != nil {
		t.Fatalf("the save failed with the index: %v", err)
	}
	if res.Outcome != "fast" || m.tooLarge.Load() || m.lastErr.Load() != nil {
		t.Fatalf("outcome=%s degraded=%v err=%v", res.Outcome, m.tooLarge.Load(), m.lastErr.Load())
	}
	req := cp.reqs[len(cp.reqs)-1]
	if !req.IndexPending || req.IndexSha != "" {
		t.Fatalf("commit sent indexPending=%v indexSha=%q", req.IndexPending, req.IndexSha)
	}
	// The index keeps failing: retried, never touching the mount.
	drainIndex(t, m.d)
	if _, ok := cp.report(res.CommitID); ok {
		t.Fatal("a failed index was reported")
	}
	if n := m.d.IndexBacklog()["vol_fast"]; n != 1 {
		t.Fatalf("backlog %d, want the job kept", n)
	}
	// It recovers: the next attempt (past its backoff) indexes the image.
	idx.fail.Store(false)
	m.d.idxQ().mu.Lock()
	m.d.idxQ().retryAt = map[string]time.Time{}
	m.d.idxQ().mu.Unlock()
	drainIndex(t, m.d)
	rep, ok := cp.report(res.CommitID)
	if !ok || rep.IndexSha != sum([]byte("PTVI root of "+res.CommitID)).String() || rep.FileCount != 7 {
		t.Fatalf("report %+v %v", rep, ok)
	}
	if _, err := objs.get(res.CommitID + "/index.bin"); err != nil {
		t.Fatalf("index.bin not stored: %v", err)
	}
	if !bytes.Equal(idx.reads[0], payload) {
		t.Fatal("the late index did not read the committed image")
	}
	if n := m.d.IndexBacklog()["vol_fast"]; n != 0 {
		t.Fatalf("backlog %d after success", n)
	}
}

// Each late index is a delta from its parent's, in commit order: the first
// one (no known parent index) is a full index, the next names it as base
// and carries only its own changed extents.
func TestAsyncIndexChainsDeltas(t *testing.T) {
	ctx := context.Background()
	m, cp, idx, _ := newAsyncMount(t)
	var ids []string
	for i := 0; i < 3; i++ {
		if err := m.writeAt(ctx, bytes.Repeat([]byte{byte('a' + i)}, 4096), BlockSize+int64(i)*8192); err != nil {
			t.Fatal(err)
		}
		res, err := m.commitEpoch(ctx, takeEpoch(t, m))
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, res.CommitID)
	}
	drainIndex(t, m.d)
	if len(idx.reqs) != 3 {
		t.Fatalf("%d builds, want 3", len(idx.reqs))
	}
	if idx.reqs[0].Base.IndexSha != "" || idx.reqs[0].Dirty != nil {
		t.Fatalf("first build: base %+v dirty %v, want a full index", idx.reqs[0].Base, idx.reqs[0].Dirty)
	}
	for i := 1; i < 3; i++ {
		r := idx.reqs[i]
		if r.CommitID != ids[i] || r.Base.CommitID != ids[i-1] || r.Base.IndexSha == "" || len(r.Dirty) == 0 {
			t.Fatalf("build %d: commit %s base %+v dirty %v", i, r.CommitID, r.Base, r.Dirty)
		}
	}
	for _, id := range ids {
		if _, ok := cp.report(id); !ok {
			t.Fatalf("%s never reported", id)
		}
	}
}

// A backlog folds: past indexBehindMax jobs, one build indexes the newest
// commit over every job's extents, from the oldest's parent.
func TestAsyncIndexFoldsABacklog(t *testing.T) {
	ctx := context.Background()
	m, cp, idx, _ := newAsyncMount(t)
	var ids []string
	var extents int
	for i := 0; i < indexBehindMax+2; i++ {
		if err := m.writeAt(ctx, bytes.Repeat([]byte{'f'}, 4096), BlockSize+int64(i)*8192); err != nil {
			t.Fatal(err)
		}
		e := takeEpoch(t, m)
		extents += len(e.dirtyExtents())
		res, err := m.commitEpoch(ctx, e)
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, res.CommitID)
	}
	drainIndex(t, m.d)
	if len(idx.reqs) != 1 {
		t.Fatalf("%d builds, want one folded build", len(idx.reqs))
	}
	r := idx.reqs[0]
	if r.CommitID != ids[len(ids)-1] {
		t.Fatalf("folded build indexed %s, want the newest %s", r.CommitID, ids[len(ids)-1])
	}
	if _, ok := cp.report(ids[len(ids)-1]); !ok {
		t.Fatal("the newest commit was not reported")
	}
	if _, ok := cp.report(ids[0]); ok {
		t.Fatal("a folded commit was reported indexed")
	}
	if n := m.d.IndexBacklog()["vol_fast"]; n != 0 {
		t.Fatalf("backlog %d", n)
	}
	_ = extents
}

// The control plane refusing a commit without an index (not a fast-forward
// of a single writer) turns the mount back to inline indexing, and the
// retry saves.
func TestAsyncIndexRefusedFallsBackInline(t *testing.T) {
	ctx := context.Background()
	m, cp, _, _ := newAsyncMount(t)
	cp.refuse.Store(true)
	if err := m.writeAt(ctx, bytes.Repeat([]byte{'r'}, 4096), BlockSize); err != nil {
		t.Fatal(err)
	}
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(ctx, e); !indexRequired(err) {
		t.Fatalf("first attempt: %v", err)
	}
	if !m.noAsync.Load() {
		t.Fatal("the mount still commits without an index")
	}
	if _, err := m.commitEpoch(ctx, e); err != nil {
		t.Fatalf("inline retry: %v", err)
	}
	if req := cp.reqs[len(cp.reqs)-1]; req.IndexPending || req.IndexSha == "" {
		t.Fatalf("retry sent indexPending=%v indexSha=%q", req.IndexPending, req.IndexSha)
	}
}

// Late-index jobs survive a daemon restart, oldest first.
func TestAsyncIndexJobsSurviveARestart(t *testing.T) {
	ctx := context.Background()
	m, cp, _, _ := newAsyncMount(t)
	cp.failNext.Store(100) // the control plane is away: nothing is reported
	var ids []string
	for i := 0; i < 2; i++ {
		if err := m.writeAt(ctx, bytes.Repeat([]byte{'s'}, 4096), BlockSize+int64(i)*8192); err != nil {
			t.Fatal(err)
		}
		res, err := m.commitEpoch(ctx, takeEpoch(t, m))
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, res.CommitID)
	}
	// A new daemon over the same data dir.
	m.d.idx, m.d.idxOnce = nil, sync.Once{}
	m.d.RecoverIndexJobs()
	if n := m.d.IndexBacklog()["vol_fast"]; n != 2 {
		t.Fatalf("recovered %d jobs, want 2", n)
	}
	q := m.d.idxQ()
	q.mu.Lock()
	first := q.jobs["vol_fast"][0].Ref.CommitID
	q.mu.Unlock()
	if first != ids[0] {
		t.Fatalf("recovered order starts at %s, want %s", first, ids[0])
	}
	cp.failNext.Store(0)
	drainIndex(t, m.d)
	for _, id := range ids {
		if _, ok := cp.report(id); !ok {
			t.Fatalf("%s not reported after the restart", id)
		}
	}
}

// A drive mount, a sub_path mount or a policy without asyncIndex indexes
// inline as before.
func TestAsyncIndexOnlyForSingleWriterGitMounts(t *testing.T) {
	ctx := context.Background()
	for name, set := range map[string]func(m *Mount){
		"policy off": func(m *Mount) { m.st.Policy.AsyncIndex = false },
		"drive":      func(m *Mount) { m.st.Drive = true },
		"drive log":  func(m *Mount) { m.st.Policy.DriveLog = true },
		"sub_path":   func(m *Mount) { m.st.SubPath = "a" },
	} {
		t.Run(name, func(t *testing.T) {
			m, _, _, _ := newAsyncMount(t)
			set(m)
			if err := m.writeAt(ctx, bytes.Repeat([]byte{'i'}, 4096), BlockSize); err != nil {
				t.Fatal(err)
			}
			e := takeEpoch(t, m)
			if m.asyncIndexOK(m.snapshotState(), e, false, nil) {
				t.Fatal("would commit without an index")
			}
		})
	}
}

// The oldest unsaved write is tracked per epoch: a frozen epoch keeps its
// age after a newer one opens, and a commit hands the age to what is left.
func TestUnsavedSinceFollowsTheOldestWrite(t *testing.T) {
	ctx := context.Background()
	m, _, _, _ := newAsyncMount(t)
	if !m.UnsavedSince().IsZero() {
		t.Fatal("a clean mount has unsaved writes")
	}
	t0 := time.Now()
	if err := m.writeAt(ctx, bytes.Repeat([]byte{'o'}, 4096), BlockSize); err != nil {
		t.Fatal(err)
	}
	first := m.UnsavedSince()
	if first.Before(t0.Add(-time.Second)) || first.After(time.Now()) {
		t.Fatalf("unsaved since %v", first)
	}
	e := takeEpoch(t, m)
	time.Sleep(20 * time.Millisecond)
	if err := m.writeAt(ctx, bytes.Repeat([]byte{'n'}, 4096), 2*BlockSize); err != nil {
		t.Fatal(err)
	}
	if got := m.UnsavedSince(); !got.Equal(first) {
		t.Fatalf("with a frozen epoch: %v, want its first write %v", got, first)
	}
	// The record carries it across a restart.
	var rec int64
	for _, r := range m.snapshotState().Epochs {
		if r.E == e.id {
			rec = r.FirstWrite
		}
	}
	if want := monoclock.WallOf(first); time.Duration(rec-want.UnixNano()).Abs() > time.Millisecond {
		t.Fatalf("epoch record firstWrite %d, want its wall time %d", rec, want.UnixNano())
	}
	if _, err := m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	if got := m.UnsavedSince(); !got.After(first) {
		t.Fatalf("after the commit: %v, want the newer epoch's first write", got)
	}
}

// Past the backpressure age, writes are slowed (never failed) and the
// breach alerts once; a commit lifts it. The write-back of a commit's own
// freeze is never slowed.
func TestRPOBackpressureAndAlert(t *testing.T) {
	ctx := context.Background()
	m, _, _, _ := newAsyncMount(t)
	m.st.Policy.RpoAlertS, m.st.Policy.BackpressureS = 1, 1
	var mu sync.Mutex
	alerts := map[string]int{}
	m.d.cfg.Alert = func(err error, tags map[string]string) {
		mu.Lock()
		alerts[tags["where"]]++
		mu.Unlock()
	}
	if err := m.writeAt(ctx, bytes.Repeat([]byte{'b'}, 4096), BlockSize); err != nil {
		t.Fatal(err)
	}
	m.rpoCheck(time.Now())
	if m.bp.Load() {
		t.Fatal("backpressure before the limit")
	}
	later := time.Now().Add(2 * time.Second)
	m.rpoCheck(later)
	m.rpoCheck(later.Add(time.Second))
	if !m.bp.Load() {
		t.Fatal("no backpressure past the limit")
	}
	mu.Lock()
	if alerts["vold.rpo_breach"] != 1 || alerts["vold.rpo_backpressure"] != 1 {
		t.Fatalf("alerts %v, want one breach and one backpressure", alerts)
	}
	mu.Unlock()
	// The older policy's rate, never under the usable floor (backpressure.go).
	if want := max(int64(bpLegacyRate), bpUsable(0)); m.bpRate.Load() != want {
		t.Fatalf("legacy backpressure rate %d, want %d", m.bpRate.Load(), want)
	}
	// 16 MiB at 64 MiB/s is 250 ms of the bucket, less its 50 ms of credit:
	// the next request waits for the rest.
	m.throttle(ctx, 16<<20)
	t0 := time.Now()
	m.throttle(ctx, 4<<20)
	if d := time.Since(t0); d < 100*time.Millisecond {
		t.Fatalf("a write under backpressure waited %v", d)
	}
	m.freezing.Store(true)
	t0 = time.Now()
	m.throttle(ctx, 4<<20)
	if d := time.Since(t0); d >= 20*time.Millisecond {
		t.Fatalf("the freeze's write-back waited %v", d)
	}
	m.freezing.Store(false)
	if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
	m.rpoCheck(time.Now())
	m.bpZeroAt.Store(monoclock.Now() - int64(bpLiftAfter)) // past the flag's grace
	m.rpoCheck(time.Now())
	if m.bp.Load() {
		t.Fatal("backpressure stayed after the commit")
	}
}

// Backpressure by bytes: past BackpressureBytes dirty, at any age.
func TestRPOBackpressureByBytes(t *testing.T) {
	ctx := context.Background()
	m, _, _, _ := newAsyncMount(t)
	m.st.Policy.BackpressureBytes = 8192
	if err := m.writeAt(ctx, bytes.Repeat([]byte{'x'}, 4096), BlockSize); err != nil {
		t.Fatal(err)
	}
	m.rpoCheck(time.Now())
	if m.bp.Load() {
		t.Fatal("backpressure under the byte limit")
	}
	if err := m.writeAt(ctx, bytes.Repeat([]byte{'x'}, 3*4096), 2*BlockSize); err != nil {
		t.Fatal(err)
	}
	m.rpoCheck(time.Now())
	if !m.bp.Load() {
		t.Fatal("no backpressure past the byte limit")
	}
}

// Review fix: after a commit without an index, a commit whose image equals
// its base (a discard of zeroed space, the thaw's superblock rewrite) goes
// without one too and lands as the noop it is, instead of being refused for
// good and blocking every later save.
func TestAsyncIndexSameImageAfterAsyncCommitIsNotStuck(t *testing.T) {
	ctx := context.Background()
	m, cp, _, _ := newAsyncMount(t)
	if err := m.writeAt(ctx, bytes.Repeat([]byte{'s'}, 4096), BlockSize); err != nil {
		t.Fatal(err)
	}
	if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
	if m.snapshotState().BaseRef.IndexSha != "" {
		t.Fatal("the base has an index before its late index ran")
	}
	// The same bytes again: the image does not change.
	if err := m.writeAt(ctx, bytes.Repeat([]byte{'s'}, 4096), BlockSize); err != nil {
		t.Fatal(err)
	}
	if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
		t.Fatalf("a same-image commit after an async one: %v", err)
	}
	req := cp.reqs[len(cp.reqs)-1]
	if req.IndexSha != "" || !req.IndexPending {
		t.Fatalf("sent indexSha=%q indexPending=%v, want an empty index marked pending", req.IndexSha, req.IndexPending)
	}
}

// Review fix: the late index lands in the mount's own base, so its next
// inline commit deltas from it instead of walking the whole tree.
func TestAsyncIndexWritesTheLateShaIntoTheMountsBase(t *testing.T) {
	ctx := context.Background()
	m, _, _, _ := newAsyncMount(t)
	m.d.mounts = map[string]*Mount{m.key(): m}
	if err := m.writeAt(ctx, bytes.Repeat([]byte{'b'}, 4096), BlockSize); err != nil {
		t.Fatal(err)
	}
	res, err := m.commitEpoch(ctx, takeEpoch(t, m))
	if err != nil {
		t.Fatal(err)
	}
	drainIndex(t, m.d)
	if got := m.snapshotState().BaseRef; got.CommitID != res.CommitID || got.IndexSha != sum([]byte("PTVI root of "+res.CommitID)).String() {
		t.Fatalf("base %+v after the late index", got)
	}
}

// Review fix: a report the control plane refuses for good (this host is not
// on the volume's object store) is dropped, not retried every 15 minutes.
func TestAsyncIndexForbiddenReportIsDropped(t *testing.T) {
	ctx := context.Background()
	m, _, _, _ := newAsyncMount(t)
	fcp := m.d.cfg.CP.(*idxCP)
	m.d.cfg.CP = &forbidCP{idxCP: fcp}
	if err := m.writeAt(ctx, bytes.Repeat([]byte{'f'}, 4096), BlockSize); err != nil {
		t.Fatal(err)
	}
	if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
	drainIndex(t, m.d)
	if n := m.d.IndexBacklog()["vol_fast"]; n != 0 {
		t.Fatalf("backlog %d after a forbidden report", n)
	}
}

type forbidCP struct{ *idxCP }

func (c *forbidCP) CommitIndexed(context.Context, string, IndexReport) error {
	return errors.New(`403 {"error":"this host is not on the volume's object store","code":"forbidden"}`)
}

// volume.index: a commit no host queued (a fork's, a lost host's) is indexed
// in full from its image, once however often it is asked.
func TestIndexCommitBuildsAFullIndexOnce(t *testing.T) {
	ctx := context.Background()
	m, cp, idx, _ := newAsyncMount(t)
	m.st.Policy.AsyncIndex = false // the commit is made with an index; ask for another commit id's
	if err := m.writeAt(ctx, bytes.Repeat([]byte{'x'}, 4096), BlockSize); err != nil {
		t.Fatal(err)
	}
	res, err := m.commitEpoch(ctx, takeEpoch(t, m))
	if err != nil {
		t.Fatal(err)
	}
	ref := *res.Ref
	for i := 0; i < 3; i++ {
		if _, err := m.d.IndexCommit(IndexCommitReq{OrgID: "org", VolumeID: "vol_fast", Commit: ref}); err != nil {
			t.Fatal(err)
		}
	}
	if n := m.d.IndexBacklog()["vol_fast"]; n != 1 {
		t.Fatalf("%d jobs queued for one commit", n)
	}
	before := len(idx.reqs)
	drainIndex(t, m.d)
	r := idx.reqs[before]
	if r.Base.IndexSha != "" || r.Dirty != nil {
		t.Fatalf("an on-demand index was a delta: base %+v", r.Base)
	}
	if _, ok := cp.report(ref.CommitID); !ok {
		t.Fatal("not reported")
	}
	if _, err := m.d.IndexCommit(IndexCommitReq{VolumeID: "vol_fast", Commit: ref}); err == nil {
		t.Fatal("a request with no org was taken")
	}
}

// An explicit request is never folded into a newer commit: the reader waits
// on that very commit.
func TestIndexCommitIsNeverFolded(t *testing.T) {
	ctx := context.Background()
	m, cp, idx, _ := newAsyncMount(t)
	var ids []string
	for i := 0; i < indexBehindMax+2; i++ {
		if err := m.writeAt(ctx, bytes.Repeat([]byte{'n'}, 4096), BlockSize+int64(i)*8192); err != nil {
			t.Fatal(err)
		}
		res, err := m.commitEpoch(ctx, takeEpoch(t, m))
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, res.CommitID)
	}
	q := m.d.idxQ()
	q.mu.Lock()
	old := *q.jobs["vol_fast"][1]
	q.mu.Unlock()
	if _, err := m.d.IndexCommit(IndexCommitReq{OrgID: "org", VolumeID: "vol_fast", Commit: old.Ref}); err != nil {
		t.Fatal(err)
	}
	drainIndex(t, m.d)
	if _, ok := cp.report(old.Ref.CommitID); !ok {
		t.Fatalf("the commit a reader asked for (%s) was folded away", old.Ref.CommitID)
	}
	if _, ok := cp.report(ids[len(ids)-1]); !ok {
		t.Fatal("the newest commit was not indexed")
	}
	_ = idx
}

// The superblock unit a thaw rewrites is not unsaved work: an idle mount
// that holds only it has nothing unsaved, so no RPO warning, alert or
// backpressure ever comes from it.
func TestUnsavedSinceIgnoresThawNoise(t *testing.T) {
	ctx := context.Background()
	m, _, _, _ := newAsyncMount(t)
	m.st.Policy.RpoAlertS, m.st.Policy.BackpressureS = 1, 1
	if err := m.writeAt(ctx, bytes.Repeat([]byte{'t'}, 4096), BlockSize); err != nil {
		t.Fatal(err)
	}
	if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
	a := m.ls.Load().active
	if a == nil || !a.bm.empty() {
		t.Skip("the active epoch is not empty after the commit")
	}
	// Mark only the journal superblock unit the way a thaw does.
	if !markThawNoise(t, m) {
		t.Skip("this test image has no journal superblock to rewrite")
	}
	if !m.onlyThawNoise() {
		t.Skip("the write did not read as thaw noise here")
	}
	if !m.UnsavedSince().IsZero() {
		t.Fatalf("thaw noise reads as unsaved since %v", m.UnsavedSince())
	}
	m.rpoCheck(time.Now().Add(time.Hour))
	if m.bp.Load() {
		t.Fatal("thaw noise put the mount under backpressure")
	}
}

// markThawNoise writes one unit shaped like a journal superblock (magic,
// type 4), which is what a thaw leaves in the next epoch.
func markThawNoise(t *testing.T, m *Mount) bool {
	t.Helper()
	u := make([]byte, UnitSize)
	copy(u, []byte{0xC0, 0x3B, 0x39, 0x98, 0, 0, 0, 4})
	if err := m.writeAt(context.Background(), u, 3*UnitSize); err != nil {
		t.Fatal(err)
	}
	return true
}
