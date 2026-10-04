//go:build linux

package vold

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"testing"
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

	t.Run("commit with data", func(t *testing.T) {
		m, cp, _ := newFastMount(t, 8*BlockSize, false)
		m.d.cfg.Index = goneIndex{fakeIndex{pageBytes: 64}}
		g := &syncGuest{fakeGuest: fakeGuest{caps: []string{GuestCap, GuestSyncCap}}}
		m.d.cfg.Guest = g
		m.Adopt([]AdoptEntry{rec("q")})
		m.Placed([]AdoptEntry{rec("q")})
		g.onSync = func() {
			if err := m.writeAt(ctx, bytes.Repeat([]byte{'x'}, 4096), BlockSize); err != nil {
				t.Error(err)
			}
		}
		if _, err := m.runCommit(ctx, CommitOpts{Reason: "background"}); err != nil {
			t.Fatal(err)
		}
		reqs := submitted(cp)
		if len(reqs) != 1 || len(reqs[0].Stats.RemovedCopies) != 1 || reqs[0].Stats.RemovedCopies[0].Path != "q" || reqs[0].ForeignOnly {
			t.Fatalf("commits %+v", reqs)
		}
	})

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

// A generation reopened under a guest that booted cold (no memory image)
// gets its records back unplaced: the renames reported in place may have
// lived only in the old guest's page cache, and a placed record whose copy
// the device lacks went out as a removed copy, deleting another mount's file
// from head. A memory resume keeps them placed. Both copies of a path (the
// one in place and the one staged over it) are kept either way.
func TestColdReopenForgetsPlacedCopies(t *testing.T) {
	const vid = "01J00000000000000000000000"
	for _, cold := range []bool{false, true} {
		m := newTestMount(t, 4*BlockSize)
		m.Adopt([]AdoptEntry{{Path: "new.txt", Vid: vid, Size: 5, MtimeMs: 1, Ino: 7}, {Path: "f", Vid: vid, Size: 5, MtimeMs: 1, Ino: 8}})
		m.Placed([]AdoptEntry{{Path: "new.txt", Vid: vid, Size: 5, MtimeMs: 1, Ino: 7}, {Path: "f", Vid: vid, Size: 5, MtimeMs: 1, Ino: 8}})
		m.Adopt([]AdoptEntry{{Path: "f", Vid: vid, Size: 6, MtimeMs: 2, Ino: 9}}) // staged over f, not yet placed
		if !m.carrierWanted(1 << 62) {
			t.Fatal("placed copies want a carrier")
		}
		// The generation retires and a new Mount reopens it.
		m.stashAdopt()
		m.adoptMu.Lock()
		m.adopt, m.adoptNext = nil, nil
		m.adoptMu.Unlock()
		m.coldReopen = cold
		m.takeAdoptStash()
		if got := m.carrierWanted(1 << 62); got == cold {
			t.Fatalf("cold=%v: carrier wanted = %v", cold, got)
		}
		a := m.adoptSnapshot()
		if len(a) != 3 {
			t.Fatalf("cold=%v: records %+v, want all three", cold, a)
		}
		for _, e := range a {
			if cold && e.PlacedAt != 0 {
				t.Fatalf("cold boot kept %s placed", e.Path)
			}
		}
		// Persisted as restored: a vold restart must not bring PlacedAt back.
		for _, e := range m.loadAdopt() {
			if cold && e.PlacedAt != 0 {
				t.Fatalf("cold boot left %s placed on disk", e.Path)
			}
		}
		// The staged copy, placed now, takes the path as before.
		m.Placed([]AdoptEntry{{Path: "f", Vid: vid, Size: 6, MtimeMs: 2, Ino: 9}})
		for _, e := range m.adoptSnapshot() {
			if e.Path == "f" && (e.Size != 6 || e.PlacedAt == 0) {
				t.Fatalf("cold=%v: f is %+v after its placement", cold, e)
			}
		}
	}
}
