//go:build linux

package vold

import (
	"bytes"
	"context"
	"os"
	"reflect"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// The late index deltas from an indexed commit of the same volume whenever
// one serves, not only the parent the job names: these are the cases that
// walked the whole filesystem before.

// commitAt writes 4 KiB of b at off and commits it without an index.
func commitAt(t *testing.T, m *Mount, off int64, b byte) CommitRef {
	t.Helper()
	if err := m.writeAt(context.Background(), bytes.Repeat([]byte{b}, 4096), off); err != nil {
		t.Fatal(err)
	}
	res, err := m.commitEpoch(context.Background(), takeEpoch(t, m))
	if err != nil {
		t.Fatal(err)
	}
	if res.Ref == nil {
		t.Fatalf("commit %s has no ref", res.CommitID)
	}
	return *res.Ref
}

// indexedAs is ref with the index sha its late index reported.
func indexedAs(t *testing.T, cp *idxCP, ref CommitRef) CommitRef {
	t.Helper()
	rep, ok := cp.report(ref.CommitID)
	if !ok {
		t.Fatalf("%s was not indexed", ref.CommitID)
	}
	ref.IndexSha = rep.IndexSha
	return ref
}

// restartIndexQueue drops the late-index state of the process, as a
// host-agent restart does, keeping the data dir.
func restartIndexQueue(d *Daemon) {
	d.idx, d.idxOnce = nil, sync.Once{}
	d.RecoverIndexJobs()
}

func lastBuild(t *testing.T, idx *lateIndex) IndexReq {
	t.Helper()
	idx.mu.Lock()
	defer idx.mu.Unlock()
	if len(idx.reqs) == 0 {
		t.Fatal("nothing was built")
	}
	return idx.reqs[len(idx.reqs)-1]
}

func unit(off int64) Extent { return Extent{Off: off, Len: UnitSize} }

// An on-demand kick can add a base to an already queued job while its
// worker is selecting a base. The worker keeps the snapshot it selected;
// the queued job keeps the new base for a retry.
func TestIndexActiveJobKeepsBaseSnapshot(t *testing.T) {
	for _, explicit := range []bool{false, true} {
		t.Run(map[bool]string{false: "queued", true: "explicit"}[explicit], func(t *testing.T) {
			m, _, _, _ := newAsyncMount(t)
			ref := commitAt(t, m, BlockSize, 'x')
			q := m.d.idxQ()
			q.mu.Lock()
			q.jobs["vol_fast"][0].Full = true // no usable dirty extent chain
			q.mu.Unlock()
			if explicit {
				if _, err := m.d.IndexCommit(IndexCommitReq{OrgID: "org", VolumeID: "vol_fast", Commit: ref}); err != nil {
					t.Fatal(err)
				}
			}
			job, _ := q.next(time.Now())
			if job == nil || job.Base != nil {
				t.Fatal("no selected job without a base")
			}
			started, stop := make(chan struct{}), make(chan struct{})
			var changed atomic.Bool
			var wg sync.WaitGroup
			wg.Add(1)
			go func() {
				defer wg.Done()
				close(started)
				for {
					select {
					case <-stop:
						return
					default:
						if job.Base != nil {
							changed.Store(true)
						}
					}
				}
			}()
			<-started
			base := CommitRef{CommitID: "vc_base", ImageSha: "image", IndexSha: "index", SizeBytes: 8 * BlockSize}
			_, err := m.d.IndexCommit(IndexCommitReq{OrgID: "org", VolumeID: "vol_fast", Commit: ref, Base: &base})
			close(stop)
			wg.Wait()
			if err != nil {
				t.Fatal(err)
			}
			if changed.Load() || job.Base != nil {
				t.Fatal("the kick changed the active worker's base snapshot")
			}
			q.mu.Lock()
			queuedBase := q.jobs["vol_fast"][0].Base
			q.mu.Unlock()
			if queuedBase == nil || *queuedBase != base {
				t.Fatal("the queued job lost the base supplied for its retry")
			}
		})
	}
}

// A restart used to lose the chain: the next commit's parent was indexed,
// but only the process that indexed it knew, so its index walked the whole
// tree. The cursor on disk keeps it.
func TestLateIndexAfterRestartDeltas(t *testing.T) {
	m, cp, idx, _ := newAsyncMount(t)
	a := commitAt(t, m, BlockSize, 'a')
	drainIndex(t, m.d)
	a = indexedAs(t, cp, a)
	restartIndexQueue(m.d)
	b := commitAt(t, m, BlockSize+8192, 'b')
	drainIndex(t, m.d)
	r := lastBuild(t, idx)
	if r.CommitID != b.CommitID || r.Base.CommitID != a.CommitID || r.Base.IndexSha != a.IndexSha {
		t.Fatalf("build of %s: base %+v, want a delta from %s", r.CommitID, r.Base, a.CommitID)
	}
	if !reflect.DeepEqual(r.Dirty, []Extent{unit(BlockSize + 8192)}) {
		t.Fatalf("dirty %v, want the commit's own extent", r.Dirty)
	}
	if rep, ok := cp.report(b.CommitID); !ok || rep.BaseCommitID != a.CommitID {
		t.Fatalf("report %+v %v, want reused parent base %s", rep, ok, a.CommitID)
	}
}

// volume.index with the control plane's base: a host that never saw the
// volume's jobs deltas from the base it names over the diff of the two
// images, even across an unindexed commit in between.
func TestIndexCommitUsesCPBase(t *testing.T) {
	m, cp, idx, _ := newAsyncMount(t)
	a := commitAt(t, m, BlockSize, 'a')
	drainIndex(t, m.d)
	a = indexedAs(t, cp, a)
	commitAt(t, m, BlockSize+8192, 'b')
	c := commitAt(t, m, 2*BlockSize+4096, 'c')
	// Another host: none of the jobs, no cursor.
	if err := os.RemoveAll(m.d.indexJobDir()); err != nil {
		t.Fatal(err)
	}
	restartIndexQueue(m.d)
	if _, err := m.d.IndexCommit(IndexCommitReq{OrgID: "org", VolumeID: "vol_fast", Commit: c, Base: &a}); err != nil {
		t.Fatal(err)
	}
	drainIndex(t, m.d)
	r := lastBuild(t, idx)
	if r.CommitID != c.CommitID || r.Base.CommitID != a.CommitID || r.Base.IndexSha != a.IndexSha {
		t.Fatalf("build of %s: base %+v, want a delta from %s", r.CommitID, r.Base, a.CommitID)
	}
	if want := []Extent{unit(BlockSize + 8192), unit(2*BlockSize + 4096)}; !reflect.DeepEqual(r.Dirty, want) {
		t.Fatalf("dirty %v, want %v", r.Dirty, want)
	}
	rep, ok := cp.report(c.CommitID)
	if !ok || rep.BaseCommitID != a.CommitID {
		t.Fatalf("report %+v %v, want it to name base %s", rep, ok, a.CommitID)
	}
}

// A chunked image's map says nothing about which 4 KiB changed: no diff.
func TestIndexCommitChunkedStaysFull(t *testing.T) {
	m, cp, idx, _ := newAsyncMount(t)
	a := commitAt(t, m, BlockSize, 'a')
	drainIndex(t, m.d)
	a = indexedAs(t, cp, a)
	c := commitAt(t, m, BlockSize+8192, 'c')
	if err := os.RemoveAll(m.d.indexJobDir()); err != nil {
		t.Fatal(err)
	}
	restartIndexQueue(m.d)
	n0 := imageDiffs.Load()
	if _, err := m.d.IndexCommit(IndexCommitReq{OrgID: "org", VolumeID: "vol_fast", Commit: c, Base: &a, Format: FormatChunked}); err != nil {
		t.Fatal(err)
	}
	drainIndex(t, m.d)
	if r := lastBuild(t, idx); r.CommitID != c.CommitID || r.Base.IndexSha != "" || r.Dirty != nil {
		t.Fatalf("a chunked image's index was a delta: base %+v dirty %v", r.Base, r.Dirty)
	}
	if imageDiffs.Load() != n0 {
		t.Fatal("a chunked image was diffed")
	}
}

// A fold with a break in its chain used to index the whole tree: it now
// diffs the newest image against the indexed commit before the backlog.
func TestFoldChainBreakDeltas(t *testing.T) {
	m, cp, idx, _ := newAsyncMount(t)
	a := commitAt(t, m, BlockSize, 'a')
	drainIndex(t, m.d)
	a = indexedAs(t, cp, a)
	var refs []CommitRef
	var want []Extent
	for i := 1; i <= indexBehindMax+2; i++ {
		off := BlockSize + int64(i)*8192
		refs = append(refs, commitAt(t, m, off, byte('m'+i)))
		want = append(want, unit(off))
	}
	q := m.d.idxQ()
	q.mu.Lock()
	q.jobs["vol_fast"][3].Parent = CommitRef{CommitID: "vc_elsewhere"}
	q.mu.Unlock()
	before := len(idx.reqs)
	drainIndex(t, m.d)
	if len(idx.reqs) != before+1 {
		t.Fatalf("%d builds, want one folded build", len(idx.reqs)-before)
	}
	r := lastBuild(t, idx)
	if r.CommitID != refs[len(refs)-1].CommitID || r.Base.CommitID != a.CommitID || r.Base.IndexSha != a.IndexSha {
		t.Fatalf("folded build of %s: base %+v, want a delta from %s", r.CommitID, r.Base, a.CommitID)
	}
	if !reflect.DeepEqual(r.Dirty, want) {
		t.Fatalf("dirty %v, want %v", r.Dirty, want)
	}
}

// A job past maxJobExtents keeps its parent and diffs the images instead of
// walking the whole tree.
func TestMaxJobExtentsOverflowDeltas(t *testing.T) {
	m, cp, idx, _ := newAsyncMount(t)
	a := commitAt(t, m, BlockSize, 'a')
	drainIndex(t, m.d)
	a = indexedAs(t, cp, a)
	b := commitAt(t, m, BlockSize+8192, 'b')
	q := m.d.idxQ()
	q.mu.Lock()
	j := q.jobs["vol_fast"][0]
	q.mu.Unlock()
	j.Dirty = make([]Extent, maxJobExtents+1)
	for i := range j.Dirty {
		j.Dirty[i] = unit(int64(i) * 2 * UnitSize)
	}
	if err := m.d.saveIndexJob(j); err != nil {
		t.Fatal(err)
	}
	if !j.Full || j.Dirty != nil || j.Parent.CommitID != a.CommitID {
		t.Fatalf("job after the overflow: full=%v dirty=%d parent %s", j.Full, len(j.Dirty), j.Parent.CommitID)
	}
	drainIndex(t, m.d)
	r := lastBuild(t, idx)
	if r.CommitID != b.CommitID || r.Base.CommitID != a.CommitID || r.Base.IndexSha == "" {
		t.Fatalf("build of %s: base %+v, want a delta from %s", r.CommitID, r.Base, a.CommitID)
	}
	if !reflect.DeepEqual(r.Dirty, []Extent{unit(BlockSize + 8192)}) {
		t.Fatalf("dirty %v", r.Dirty)
	}
}

// A reader asking for the newest of a backlog: its index goes first, and the
// older jobs, whose parents are no longer indexed in order, delta from the
// nearest indexed commit instead of each walking the whole tree.
func TestExplicitJumpOlderJobsDelta(t *testing.T) {
	m, _, idx, _ := newAsyncMount(t)
	var refs []CommitRef
	for i := 0; i < 4; i++ {
		refs = append(refs, commitAt(t, m, BlockSize+int64(i)*8192, byte('j'+i)))
	}
	if _, err := m.d.IndexCommit(IndexCommitReq{OrgID: "org", VolumeID: "vol_fast", Commit: refs[3]}); err != nil {
		t.Fatal(err)
	}
	before := len(idx.reqs)
	drainIndex(t, m.d)
	got := idx.reqs[before:]
	if len(got) != 4 || got[0].CommitID != refs[3].CommitID {
		t.Fatalf("%d builds, first %s; want 4, the newest first", len(got), got[0].CommitID)
	}
	for i, r := range got[1:] {
		if r.CommitID != refs[i].CommitID || r.Base.IndexSha == "" || r.Dirty == nil {
			t.Fatalf("build %d (%s): base %+v dirty %v, want a delta", i+1, r.CommitID, r.Base, r.Dirty)
		}
	}
}

// A base whose index is gone (purged) is not retried forever: the job
// builds from what is left, here the whole tree, and lands.
func TestStaleCursorFallsBack(t *testing.T) {
	for _, restart := range []bool{false, true} {
		t.Run(map[bool]string{false: "done", true: "cursor"}[restart], func(t *testing.T) {
			m, cp, idx, _ := newAsyncMount(t)
			a := commitAt(t, m, BlockSize, 'a')
			drainIndex(t, m.d)
			if restart {
				restartIndexQueue(m.d)
			}
			idx.mu.Lock()
			idx.gone[a.CommitID] = true
			tries := idx.tries
			idx.mu.Unlock()
			b := commitAt(t, m, BlockSize+8192, 'b')
			drainIndex(t, m.d)
			if _, ok := cp.report(b.CommitID); !ok {
				t.Fatal("the job never landed")
			}
			if n := m.d.IndexBacklog()["vol_fast"]; n != 0 {
				t.Fatalf("backlog %d", n)
			}
			if r := lastBuild(t, idx); r.CommitID != b.CommitID || r.Base.IndexSha != "" {
				t.Fatalf("build of %s: base %+v, want the whole tree", r.CommitID, r.Base)
			}
			idx.mu.Lock()
			defer idx.mu.Unlock()
			if idx.tries-tries != 2 {
				t.Fatalf("%d builds, want the delta and the full one", idx.tries-tries)
			}
		})
	}
}

// The control plane refuses an index whose base expired meanwhile: the job
// builds again from another base (here none: the whole tree) and lands.
func TestBaseGoneAtReportRedoes(t *testing.T) {
	for _, source := range []string{"cp", "parent", "restarted-parent"} {
		t.Run(source, func(t *testing.T) {
			m, cp, idx, _ := newAsyncMount(t)
			a := commitAt(t, m, BlockSize, 'a')
			drainIndex(t, m.d)
			a = indexedAs(t, cp, a)
			c := commitAt(t, m, BlockSize+8192, 'c')
			if source == "cp" {
				if err := os.RemoveAll(m.d.indexJobDir()); err != nil {
					t.Fatal(err)
				}
			}
			if source != "parent" {
				restartIndexQueue(m.d)
			}
			cp.mu.Lock()
			cp.baseGone[a.CommitID] = true
			cp.mu.Unlock()
			before := len(idx.reqs)
			if source == "cp" {
				if _, err := m.d.IndexCommit(IndexCommitReq{OrgID: "org", VolumeID: "vol_fast", Commit: c, Base: &a}); err != nil {
					t.Fatal(err)
				}
			}
			drainIndex(t, m.d)
			got := idx.reqs[before:]
			if len(got) != 2 || got[0].Base.CommitID != a.CommitID || got[1].Base.IndexSha != "" {
				t.Fatalf("builds %d; want a delta from %s, then the whole tree", len(got), a.CommitID)
			}
			rep, ok := cp.report(c.CommitID)
			if !ok || rep.BaseCommitID != "" {
				t.Fatalf("report %+v %v, want the full index landed", rep, ok)
			}
			if n := m.d.IndexBacklog()["vol_fast"]; n != 0 {
				t.Fatalf("backlog %d", n)
			}
		})
	}
}

// The common path is untouched: a job whose parent's index is known
// deltas over its own extents, with no image diff.
func TestContiguousPathUnchanged(t *testing.T) {
	m, cp, idx, _ := newAsyncMount(t)
	a := commitAt(t, m, BlockSize, 'a')
	drainIndex(t, m.d)
	a = indexedAs(t, cp, a)
	b := commitAt(t, m, BlockSize+8192, 'b')
	q := m.d.idxQ()
	q.mu.Lock()
	dirty := append([]Extent(nil), q.jobs["vol_fast"][0].Dirty...)
	q.mu.Unlock()
	n0 := imageDiffs.Load()
	drainIndex(t, m.d)
	if imageDiffs.Load() != n0 {
		t.Fatal("a contiguous job diffed the images")
	}
	r := lastBuild(t, idx)
	if r.CommitID != b.CommitID || r.Base != a || !reflect.DeepEqual(r.Dirty, dirty) {
		t.Fatalf("build of %s: base %+v dirty %v; want base %+v dirty %v", r.CommitID, r.Base, r.Dirty, a, dirty)
	}
}
