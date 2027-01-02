//go:build linux

package vold

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"testing"
	"time"
)

// goneIndex is an indexer whose image holds none of the placed copies: each
// adopted record with PlacedAt comes back removed (the host agent's
// volRemovedCopies with every Stat answering ENOENT).
type goneIndex struct{ fakeIndex }

func (x goneIndex) Build(ctx context.Context, r IndexReq) (IndexResult, error) {
	res, err := x.fakeIndex.Build(ctx, r)
	for _, a := range r.Adopt {
		if a.PlacedAt != 0 {
			res.Removed = append(res.Removed, RemovedCopy{Path: a.Path, Vid: a.Vid})
			res.Adopted = append(res.Adopted, a.Path)
		}
	}
	res.ForeignOnly = true // what the delta alone said: the removal must undo it
	return res, err
}

// A drive mount gets a copy of p (another commit's version), and the guest
// removes it before any commit of the mount indexed it. Its delta shows
// nothing for p, so the removal is named: by the next commit with data, or,
// when the guest's only change was the removal and the device is clean, by
// a carrier commit of the base alone. Only a copy reported in place before
// the guest was synced counts; the record goes once a commit carried it.
func TestRemovedCopyIsCarried(t *testing.T) {
	ctx := context.Background()
	const vid = "01J00000000000000000000000"
	rec := func(p string) AdoptEntry { return AdoptEntry{Path: p, Vid: vid, Size: 5, MtimeMs: 1, Ino: 7} }
	submitted := func(cp *fastCP) []CommitReq {
		cp.mu.Lock()
		defer cp.mu.Unlock()
		return append([]CommitReq(nil), cp.reqs...)
	}

	t.Run("carrier on a clean device", func(t *testing.T) {
		m, cp, _ := newFastMount(t, 8*BlockSize, false)
		m.d.cfg.Index = goneIndex{fakeIndex{pageBytes: 64}}
		g := &syncGuest{fakeGuest: fakeGuest{caps: []string{GuestCap, GuestSyncCap}}}
		m.d.cfg.Guest = g

		// Recorded but never reported in place: the sync may not have
		// renamed it yet, so its absence says nothing.
		m.Adopt([]AdoptEntry{rec("unplaced")})
		if res, err := m.runCommit(ctx, CommitOpts{Reason: "api"}); err != nil || res.Outcome != "noop" || len(submitted(cp)) != 0 {
			t.Fatalf("unplaced: %+v %v, %d commits", res, err, len(submitted(cp)))
		}

		// Reported in place while the guest syncs: after the cut, so the
		// synced device may predate the rename.
		m.Adopt([]AdoptEntry{rec("late")})
		g.onSync = func() { m.Placed([]AdoptEntry{rec("late")}) }
		if res, err := m.runCommit(ctx, CommitOpts{Reason: "api"}); err != nil || res.Outcome != "noop" || len(submitted(cp)) != 0 {
			t.Fatalf("placed after the cut: %+v %v, %d commits", res, err, len(submitted(cp)))
		}
		g.onSync = nil

		// "late" was placed before this sync: the empty epoch carries it.
		m.Adopt([]AdoptEntry{rec("p")})
		m.Placed([]AdoptEntry{rec("p")})
		if !m.carrierWanted(1 << 62) {
			t.Fatal("a placed, unsettled copy wants a carrier")
		}
		res, err := m.runCommit(ctx, CommitOpts{Reason: "background"})
		if err != nil {
			t.Fatal(err)
		}
		reqs := submitted(cp)
		if len(reqs) != 1 || res.Outcome == "noop" {
			t.Fatalf("carrier: %+v, %d commits", res, len(reqs))
		}
		got := map[string]string{}
		for _, r := range reqs[0].Stats.RemovedCopies {
			got[r.Path] = r.Vid
		}
		if len(got) != 2 || got["p"] != vid || got["late"] != vid || reqs[0].ForeignOnly {
			t.Fatalf("carried %+v foreignOnly=%v, want p and late, not foreign-only", reqs[0].Stats.RemovedCopies, reqs[0].ForeignOnly)
		}
		if reqs[0].ImageSha != m.BaseRef().ImageSha || m.BaseRef().CommitID != reqs[0].CommitID {
			t.Fatalf("carrier image %s base %+v", reqs[0].ImageSha, m.BaseRef())
		}
		left := map[string]bool{}
		for _, a := range m.adoptSnapshot() {
			left[a.Path] = true
		}
		if len(left) != 1 || !left["unplaced"] {
			t.Fatalf("records left %v, want only the unplaced one", left)
		}
		// Nothing left to carry: the next commit of a clean device is a noop.
		if res, err := m.runCommit(ctx, CommitOpts{Reason: "background"}); err != nil || res.Outcome != "noop" || len(submitted(cp)) != 1 {
			t.Fatalf("after: %+v %v, %d commits", res, err, len(submitted(cp)))
		}
	})

	for _, sub := range []string{"", "a"} {
		t.Run("commit with data, sub_path "+strconv.Quote(sub), func(t *testing.T) {
			m, cp, _ := newFastMount(t, 8*BlockSize, false)
			m.st.SubPath = sub
			m.d.cfg.Index = goneIndex{fakeIndex{pageBytes: 64}}
			g := &syncGuest{fakeGuest: fakeGuest{caps: []string{GuestCap, GuestSyncCap}}}
			m.d.cfg.Guest = g
			m.Adopt([]AdoptEntry{rec("q")})
			m.Placed([]AdoptEntry{rec("q")})
			write := func() {
				if err := m.writeAt(ctx, bytes.Repeat([]byte{'x'}, 4096), BlockSize); err != nil {
					t.Error(err)
				}
			}
			if g.onSync = write; sub != "" {
				g.onSync = nil // no commit looks behind a clean device there
				write()
			}
			if _, err := m.runCommit(ctx, CommitOpts{Reason: "background"}); err != nil {
				t.Fatal(err)
			}
			reqs := submitted(cp)
			if len(reqs) != 1 || len(reqs[0].Stats.RemovedCopies) != 1 || reqs[0].Stats.RemovedCopies[0].Path != "q" || reqs[0].ForeignOnly {
				t.Fatalf("commits %+v", reqs)
			}
		})
	}

	t.Run("placed record survives a restart", func(t *testing.T) {
		m := newTestMount(t, 4*BlockSize)
		m.Adopt([]AdoptEntry{rec("r")})
		m.Placed([]AdoptEntry{rec("r")})
		// A newer copy at the same path is a new record, not yet placed.
		m.Placed([]AdoptEntry{{Path: "r", Vid: vid, Size: 6}})
		loaded := m.loadAdopt()
		if len(loaded) != 1 || loaded[0].PlacedAt == 0 || !sameAdopt(loaded[0], rec("r")) {
			t.Fatalf("loaded %+v", loaded)
		}
		if _, err := os.Stat(filepath.Join(m.dir, adoptFile)); err != nil {
			t.Fatal(err)
		}
		// The new copy's record starts unplaced; it waits behind the placed
		// one until its own rename is reported.
		m.Adopt([]AdoptEntry{{Path: "r", Vid: vid, Size: 6}})
		a := m.adoptSnapshot()
		if len(a) != 2 || a[0].PlacedAt == 0 || a[1].Size != 6 || a[1].PlacedAt != 0 {
			t.Fatalf("a new copy at the path must start unplaced: %+v", a)
		}
		m.Placed([]AdoptEntry{{Path: "r", Vid: vid, Size: 6}})
		if a := m.adoptSnapshot(); len(a) != 1 || a[0].Size != 6 || a[0].PlacedAt == 0 {
			t.Fatalf("the new copy, placed, takes the path: %+v", a)
		}
	})
}

// flakyCP fails its first intents, as a control plane that is away does.
type flakyCP struct {
	*fastCP
	fail int
}

func (c *flakyCP) BeginIntent(ctx context.Context, r IntentReq) (Intent, error) {
	c.fastCP.mu.Lock()
	failing := c.fail > 0
	c.fail--
	c.fastCP.mu.Unlock()
	if failing {
		return Intent{}, context.DeadlineExceeded
	}
	return c.fastCP.BeginIntent(ctx, r)
}

// heldIndex is an image that holds one copy at a path: a record naming
// exactly that copy adopts it, and without one the path is the mount's own
// write (what volAdoptOps does).
type heldIndex struct {
	fakeIndex
	held AdoptEntry
	mu   sync.Mutex
	sent [][]AdoptEntry
	own  int
}

func (x *heldIndex) Build(ctx context.Context, r IndexReq) (IndexResult, error) {
	res, err := x.fakeIndex.Build(ctx, r)
	x.mu.Lock()
	defer x.mu.Unlock()
	x.sent = append(x.sent, append([]AdoptEntry(nil), r.Adopt...))
	adopted := false
	for _, a := range r.Adopt {
		adopted = adopted || sameAdopt(a, x.held)
	}
	if !adopted {
		x.own++
	}
	res.Adopted = []string{x.held.Path}
	return res, err
}

// A commit that fails after its epoch was taken (the control plane away) is
// retried with the same image while the change log places a newer copy over
// the one that image holds. The retry still adopts the copy in its image,
// and leaves the newer copy's record for the commit that holds it.
func TestCommitRetryAdoptsTheCopiesItsImageHolds(t *testing.T) {
	ctx := context.Background()
	m, fcp, _ := newFastMount(t, 8*BlockSize, false)
	m.d.cfg.CP = &flakyCP{fastCP: fcp, fail: 1}
	older := AdoptEntry{Path: "w/rw0/f17.json", Vid: "01J00000000000000000000001", Size: 5, MtimeMs: 1, Ino: 7, LogAt: 1}
	newer := AdoptEntry{Path: "w/rw0/f17.json", Vid: "01J00000000000000000000002", Size: 9, MtimeMs: 2, Ino: 8, LogAt: 2}
	idx := &heldIndex{fakeIndex: fakeIndex{pageBytes: 64}, held: older}
	m.d.cfg.Index = idx

	m.Adopt([]AdoptEntry{older})
	m.Placed([]AdoptEntry{older})
	if err := m.writeAt(ctx, bytes.Repeat([]byte{'x'}, 4096), BlockSize); err != nil {
		t.Fatal(err)
	}
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(ctx, e); err == nil {
		t.Fatal("the first attempt should fail")
	}
	// The log places a newer copy before the retry.
	m.Adopt([]AdoptEntry{newer})
	m.Placed([]AdoptEntry{newer})
	if _, err := m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	if idx.own != 0 {
		t.Fatalf("%d attempt(s) read the copy in the image as the mount's own write (sent %+v)", idx.own, idx.sent)
	}
	left := m.adoptSnapshot()
	if len(left) != 1 || !sameAdopt(left[0], newer) {
		t.Fatalf("records left %+v, want only the newer copy's", left)
	}
}

// A sync's commit (it does not wait for holds) arrives while a change-log
// step has recorded a newer copy and not yet renamed it into place. Frozen
// then, its image holds the older copy, and settling the path with both
// records left the newer copy, renamed after the thaw, matching none. The
// commit waits for the step to end, so its image holds the copy now placed.
func TestSyncCommitWaitsOutAChangeLogStep(t *testing.T) {
	ctx := context.Background()
	m, _, _ := newFastMount(t, 8*BlockSize, false)
	m.d.cfg.Guest = &fakeGuest{caps: []string{GuestCap}}
	older := AdoptEntry{Path: "w/rw0/f17.json", Vid: "01J00000000000000000000001", Size: 5, MtimeMs: 1, Ino: 7, LogAt: 1}
	newer := AdoptEntry{Path: "w/rw0/f17.json", Vid: "01J00000000000000000000002", Size: 9, MtimeMs: 2, Ino: 8, LogAt: 2}
	idx := &heldIndex{fakeIndex: fakeIndex{pageBytes: 64}, held: newer}
	m.d.cfg.Index = idx
	m.Adopt([]AdoptEntry{older})
	m.Placed([]AdoptEntry{older})
	if err := m.writeAt(ctx, bytes.Repeat([]byte{'x'}, 4096), BlockSize); err != nil {
		t.Fatal(err)
	}

	// The step: its hold, then its record; the rename is still to come.
	step := StepHolderPrefix + "1"
	m.HoldFor(step, 15*time.Second)
	m.Adopt([]AdoptEntry{newer})
	done := make(chan error, 1)
	go func() {
		_, err := m.runCommit(ctx, CommitOpts{Reason: "sync"})
		done <- err
	}()
	select {
	case err := <-done:
		t.Fatalf("the commit ran in the middle of the step (err %v)", err)
	case <-time.After(100 * time.Millisecond):
	}
	m.Placed([]AdoptEntry{newer}) // renamed into place
	m.HoldFor(step, 0)
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the commit never ran after the step ended")
	}
	if len(idx.sent) != 1 {
		t.Fatalf("%d index builds", len(idx.sent))
	}
	placed := false
	for _, a := range idx.sent[0] {
		placed = placed || sameAdopt(a, newer) && a.PlacedAt != 0
	}
	if !placed || idx.own != 0 {
		t.Fatalf("sent %+v own=%d: want the newer copy recorded as placed before the freeze", idx.sent[0], idx.own)
	}
}

// A copy step whose hold still waits for the commit in flight has recorded
// nothing: the commit does not wait for it (each would wait for the other).
func TestCommitDoesNotWaitForAStepBehindIt(t *testing.T) {
	ctx := context.Background()
	m, _, _ := newFastMount(t, 8*BlockSize, false)
	m.d.cfg.Guest = &fakeGuest{caps: []string{GuestCap}}
	if err := m.writeAt(ctx, bytes.Repeat([]byte{'x'}, 4096), BlockSize); err != nil {
		t.Fatal(err)
	}
	m.commitMu.Lock() // a commit in flight
	held := make(chan struct{})
	go func() {
		m.HoldFor(StepHolderPrefix+"2", 15*time.Second)
		close(held)
	}()
	time.Sleep(20 * time.Millisecond)
	m.commitMu.Unlock()
	<-held
	m.HoldFor(StepHolderPrefix+"2", 0)
	// Now one that never got past its wait: set as runCommit holds commitMu.
	m.holdMu.Lock()
	m.setHoldLocked(StepHolderPrefix+"3", 15*time.Second)
	m.holdMu.Unlock()
	start := time.Now()
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "sync"}); err != nil {
		t.Fatal(err)
	}
	if d := time.Since(start); d > 2*time.Second {
		t.Fatalf("the commit waited %s for a step that had not started", d)
	}
}
