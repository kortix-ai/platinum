//go:build linux

package vold

import (
	"bytes"
	"context"
	"math/rand"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

// memStore is an in-memory BlockStore.
type memStore struct {
	mu sync.Mutex
	m  map[string][]byte
}

func (s *memStore) Get(_ context.Context, org, sha string) ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	b, ok := s.m[org+"/"+sha]
	if !ok {
		return nil, os.ErrNotExist
	}
	return append([]byte(nil), b...), nil
}

func (s *memStore) Put(_ context.Context, org string, raw []byte) (string, bool, error) {
	h := sum(raw).String()
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.m[org+"/"+h]; ok {
		return h, false, nil
	}
	s.m[org+"/"+h] = append([]byte(nil), raw...)
	return h, true, nil
}

func (s *memStore) Has(_ context.Context, org, sha string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.m[org+"/"+sha]
	return ok, nil
}

func newTestMount(t testing.TB, size int64) *Mount {
	t.Helper()
	dir := t.TempDir()
	l1 := openScanned(t, filepath.Join(dir, "l1"))
	d := &Daemon{cfg: Config{Store: &memStore{m: map[string][]byte{}}, Parallelism: 4, DataDir: dir}, l1: l1,
		mounts: map[string]*Mount{}, raSem: make(chan struct{}, 8), l2: newL2Tier(context.Background(), nil), s3Queue: make(chan fastAckPut, 8)}
	d.ctx, d.cancel = context.WithCancel(context.Background())
	t.Cleanup(d.cancel)
	mdir := filepath.Join(dir, "m")
	if err := os.MkdirAll(mdir, 0o700); err != nil {
		t.Fatal(err)
	}
	m := d.newMount(mdir)
	// A write to an RPO mount persists its epoch's first write from a goroutine
	// (goPersistFirstWrite, counted in m.persists) that saves state into mdir.
	// Registered after t.TempDir, so it runs before the dir is removed: one still
	// saving failed TestUnsavedSinceIgnoresThawNoise with "TempDir RemoveAll
	// cleanup: ... m: directory not empty" on two Dev deploy attempts in a row
	// (2026-11-18, run 44228809174).
	t.Cleanup(m.persists.Wait)
	m.st = mountState{MountID: "vm_test", OrgID: "org", Generation: 1, NextEpoch: 2, DevID: -1, Epochs: []epochRec{{E: 1, State: epActive}}}
	e, err := openEpoch(mdir, 1, size)
	if err != nil {
		t.Fatal(err)
	}
	m.ls.Store(&layerSet{active: e, base: EmptyImage(size)})
	return m
}

// commitOldest composes and stores the oldest frozen epoch, then merges it
// into the base: the data half of commitEpoch, without the control plane.
func commitOldest(t *testing.T, m *Mount) {
	t.Helper()
	e := m.oldestFrozen()
	if e == nil {
		return
	}
	base := m.ls.Load().base
	next := base.Clone()
	buf := make([]byte, BlockSize)
	for _, blk := range e.bm.dirtyBlocks() {
		sha, _, err := m.commitBlock(context.Background(), e, base, blk, buf, false)
		if err != nil {
			t.Fatalf("commit block %d: %v", blk, err)
		}
		next.Set(blk, sha)
	}
	m.mergeDown(e, next)
}

// TestLayeredWritesMatchModel drives the overlay stack (partial units, whole
// units, discards, epoch switches, commits merged into the base) against a
// flat byte model. Any divergence is data a commit would publish wrongly.
func TestLayeredWritesMatchModel(t *testing.T) {
	const size = 8 * BlockSize
	type op struct {
		kind string // write | zero | switch | commit
		off  int64
		n    int64
	}
	fixed := []struct {
		name string
		ops  []op
	}{
		{"partial unit then commit", []op{{"write", 512, 512}, {"switch", 0, 0}, {"commit", 0, 0}}},
		{"straddles units and blocks", []op{{"write", BlockSize - 1536, 8192}, {"switch", 0, 0}, {"commit", 0, 0}, {"write", BlockSize - 512, 1024}}},
		{"write over frozen epoch", []op{{"write", 0, 3 * UnitSize}, {"switch", 0, 0}, {"write", 1024, 512}, {"switch", 0, 0}, {"commit", 0, 0}, {"commit", 0, 0}}},
		{"discard then partial write", []op{{"write", 0, BlockSize}, {"switch", 0, 0}, {"commit", 0, 0}, {"zero", 0, 2 * UnitSize}, {"write", 512, 512}}},
		{"partial discard", []op{{"write", 4096, 16384}, {"zero", 5000, 9000}, {"switch", 0, 0}, {"commit", 0, 0}}},
		{"whole block zero becomes a hole", []op{{"write", BlockSize, BlockSize}, {"switch", 0, 0}, {"commit", 0, 0}, {"zero", BlockSize, BlockSize}, {"switch", 0, 0}, {"commit", 0, 0}}},
	}
	rng := rand.New(rand.NewSource(7))
	var random []op
	kinds := []string{"write", "write", "write", "zero", "switch", "commit"}
	for i := 0; i < 400; i++ {
		k := kinds[rng.Intn(len(kinds))]
		off := int64(rng.Intn(size/512)) * 512
		n := int64(rng.Intn(64)+1) * 512
		if rng.Intn(4) == 0 {
			n = int64(rng.Intn(3)+1) * BlockSize / 2
		}
		if off+n > size {
			n = size - off
		}
		random = append(random, op{k, off, n})
	}
	fixed = append(fixed, struct {
		name string
		ops  []op
	}{"random", append(random, op{"switch", 0, 0}, op{"commit", 0, 0}, op{"commit", 0, 0})})

	for _, tc := range fixed {
		t.Run(tc.name, func(t *testing.T) {
			m := newTestMount(t, size)
			model := make([]byte, size)
			ctx := context.Background()
			fill := byte(1)
			for i, o := range tc.ops {
				switch o.kind {
				case "write":
					p := bytes.Repeat([]byte{fill}, int(o.n))
					for j := range p {
						p[j] ^= byte(j * 31)
					}
					fill++
					if err := m.writeAt(ctx, p, o.off); err != nil {
						t.Fatalf("op %d write: %v", i, err)
					}
					copy(model[o.off:], p)
				case "zero":
					if err := m.zeroRange(ctx, o.off, o.n); err != nil {
						t.Fatalf("op %d zero: %v", i, err)
					}
					clear(model[o.off : o.off+o.n])
				case "switch":
					if _, err := m.switchEpoch(false); err != nil {
						t.Fatalf("op %d switch: %v", i, err)
					}
				case "commit":
					commitOldest(t, m)
				}
				// A sector-aligned probe around the op, then the whole image.
				lo := max(0, o.off-UnitSize) &^ 511
				hi := min(int64(size), o.off+o.n+UnitSize)
				got := make([]byte, hi-lo)
				if err := m.readAt(ctx, got, lo); err != nil {
					t.Fatalf("op %d read: %v", i, err)
				}
				if !bytes.Equal(got, model[lo:hi]) {
					t.Fatalf("op %d (%s %d+%d): read diverges from model", i, o.kind, o.off, o.n)
				}
			}
			got := make([]byte, size)
			if err := m.readAt(ctx, got, 0); err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(got, model) {
				t.Fatal("final image diverges from model")
			}
			// Everything committed: the base alone must equal the model.
			for len(m.ls.Load().frozen) > 0 {
				commitOldest(t, m)
			}
			if _, err := m.switchEpoch(false); err != nil {
				t.Fatal(err)
			}
			commitOldest(t, m)
			base := &layerSet{base: m.ls.Load().base}
			if err := base.readAt(ctx, m, got, 0, true); err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(got, model) {
				t.Fatal("committed base diverges from model")
			}
		})
	}
}

// A hold waits out the commit in flight and then holds for its whole
// duration: a commit slower than the hold must not use it up, or a
// cadence commit runs while the sync that asked for it applies.
func TestHoldCountsFromAfterTheCommitInFlight(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	m.commitMu.Lock() // a commit in flight
	returned := make(chan struct{})
	go func() {
		m.Hold(300 * time.Millisecond)
		close(returned)
	}()
	time.Sleep(50 * time.Millisecond)
	if !m.held(time.Now()) {
		t.Fatal("no hold while waiting for the commit in flight: a cadence commit can start behind it")
	}
	time.Sleep(400 * time.Millisecond) // the commit outlasts the hold asked for
	m.commitMu.Unlock()
	<-returned
	if !m.held(time.Now()) {
		t.Fatal("the hold had lapsed when Hold returned")
	}
	if m.held(time.Now().Add(350 * time.Millisecond)) {
		t.Fatal("the hold outlasts what was asked")
	}

	// A renewal of a live hold does not wait for a commit in flight.
	m.commitMu.Lock()
	renewed := make(chan struct{})
	go func() {
		m.Hold(time.Second)
		close(renewed)
	}()
	select {
	case <-renewed:
	case <-time.After(200 * time.Millisecond):
		t.Fatal("a renewal waited for the commit in flight")
	}
	m.commitMu.Unlock()
	m.Hold(0)

	// Released while it waited (the sync gave up): it stays released.
	m.commitMu.Lock()
	returned = make(chan struct{})
	go func() {
		m.Hold(time.Second)
		close(returned)
	}()
	time.Sleep(50 * time.Millisecond)
	m.Hold(0)
	m.commitMu.Unlock()
	<-returned
	if m.held(time.Now()) {
		t.Fatal("a released hold came back once the commit in flight ended")
	}
}

// A sync's hold that starts while a detach already holds still waits out the
// commit in flight, and each holder's hold counts from its own drain: the
// detach releasing meanwhile does not end the sync's, and the sync's renewal
// after its drain does not resurrect the detach's.
func TestHoldersDrainAndRenewIndependently(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	m.HoldFor("detach", time.Second)
	m.commitMu.Lock() // an explicit commit in flight under the detach's hold
	returned := make(chan struct{})
	go func() {
		m.HoldFor("sync", 300*time.Millisecond)
		close(returned)
	}()
	select {
	case <-returned:
		t.Fatal("a new holder did not wait for the commit in flight because another holder held")
	case <-time.After(100 * time.Millisecond):
	}
	m.HoldFor("detach", 0)
	if !m.held(time.Now()) {
		t.Fatal("the detach's release ended the sync's hold")
	}
	time.Sleep(300 * time.Millisecond) // the commit outlasts the sync's hold
	m.commitMu.Unlock()
	<-returned
	if !m.held(time.Now()) {
		t.Fatal("the sync's hold had lapsed when HoldFor returned")
	}
	if m.held(time.Now().Add(350 * time.Millisecond)) {
		t.Fatal("the released detach hold came back, or the sync's outlasts what it asked")
	}
	m.HoldFor("sync", 0)
	if m.held(time.Now()) {
		t.Fatal("a hold is left after every holder released")
	}
}

// Adoption records outlive the host agent: a generation reopened by a new
// process finds the copies its sync made, so its next commit does not carry
// them as the mount's own changes.
func TestAdoptionRecordsSurviveARestart(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	m.Adopt([]AdoptEntry{{Path: "a/b.txt", Vid: "01J0000000000000000000000A", Size: 3, MtimeMs: 7, Ino: 12}, {Path: "a", Vid: "01J0000000000000000000000A", Ino: 11, Dir: true}})
	// What a new process has: no records in memory, none stashed.
	m.adoptMu.Lock()
	m.adopt = nil
	m.adoptMu.Unlock()
	adoptStash.Delete(m.adoptStashKey())
	m.takeAdoptStash()
	if got := len(m.adoptSnapshot()); got != 2 {
		t.Fatalf("records after a restart = %d, want 2", got)
	}
	snap := m.adoptSnapshot()
	m.adoptSettled(snap, []string{"a/b.txt", "a"})
	if _, err := os.Stat(filepath.Join(m.dir, adoptFile)); !os.IsNotExist(err) {
		t.Fatalf("settled records left on disk: %v", err)
	}
}

// Log-applied records are written with the adoption, outlive the commit that
// settles it and a restart, and expire.
func TestLogAppliedRecordsSurviveARestartAndExpire(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	now := time.Now()
	m.Adopt([]AdoptEntry{
		{Path: "a.txt", Vid: "01J0000000000000000000000A", Size: 3, LogAt: now.UnixMilli()},
		{Path: "old.txt", Vid: "01J0000000000000000000000A", Size: 3, LogAt: now.Add(-2 * logRecKeep).UnixMilli()},
		{Path: "sync.txt", Vid: "01J0000000000000000000000A", Size: 3}, // a plain sync copy: not a log record
	})
	snap := m.adoptSnapshot()
	m.adoptSettled(snap, []string{"a.txt", "old.txt", "sync.txt"}) // the commit indexed them
	// A new process: nothing in memory.
	m.adoptMu.Lock()
	m.logRecs = nil
	m.adoptMu.Unlock()
	adoptStash.Delete(m.adoptStashKey())
	m.takeAdoptStash()
	got := m.LogApplied()
	if len(got) != 1 || got[0].Path != "a.txt" {
		t.Fatalf("records after a restart = %+v, want only a.txt", got)
	}
	// Expiry drops it, and the file with it.
	m.adoptMu.Lock()
	e := m.logRecs["a.txt"]
	e.LogAt = now.Add(-2 * logRecKeep).UnixMilli()
	m.logRecs["a.txt"] = e
	m.adoptMu.Unlock()
	if len(m.LogApplied()) != 0 {
		t.Fatal("an expired record is still served")
	}
	if _, err := os.Stat(filepath.Join(m.dir, logRecFile)); !os.IsNotExist(err) {
		t.Fatalf("expired records left on disk: %v", err)
	}
}

// A copy record not yet in place (a sync staged its copy, the rename is still
// to come) never replaces the record of a copy already in place at the path:
// when the rename was refused because another applier's copy got there first,
// that copy, still in place, matched no record and committed as the mount's
// own write. Both go to the index until the new copy lands (then it takes
// the path) or a commit settles the path.
func TestPlacedAdoptionRecordIsNotReplacedByAnUnplacedOne(t *testing.T) {
	const vid = "01J0000000000000000000000A"
	logCopy := AdoptEntry{Path: "d/f.bin", Vid: vid, Size: 3, MtimeMs: 7, Ino: 21, LogAt: time.Now().UnixMilli()}
	syncCopy := AdoptEntry{Path: "d/f.bin", Vid: vid, Size: 3, MtimeMs: 7, Ino: 22}
	recs := func(m *Mount) (placed, waiting []AdoptEntry) {
		for _, e := range m.adoptSnapshot() {
			if e.PlacedAt > 0 {
				placed = append(placed, e)
			} else {
				waiting = append(waiting, e)
			}
		}
		return placed, waiting
	}

	t.Run("refused rename leaves the placed record", func(t *testing.T) {
		m := newTestMount(t, 4*BlockSize)
		m.Adopt([]AdoptEntry{logCopy})
		m.Placed([]AdoptEntry{logCopy})
		m.Adopt([]AdoptEntry{syncCopy}) // its rename is then refused: no Placed
		placed, waiting := recs(m)
		if len(placed) != 1 || placed[0].Ino != 21 || len(waiting) != 1 || waiting[0].Ino != 22 {
			t.Fatalf("placed %+v waiting %+v, want the log's copy in place and the sync's waiting", placed, waiting)
		}
		if !m.carrierWanted(1 << 62) {
			t.Fatal("the placed copy must still count for a removal")
		}
		// Both survive a restart, in the same roles.
		m.adoptMu.Lock()
		m.adopt, m.adoptNext = nil, nil
		m.adoptMu.Unlock()
		adoptStash.Delete(m.adoptStashKey())
		m.takeAdoptStash()
		if p2, w2 := recs(m); len(p2) != 1 || p2[0].Ino != 21 || len(w2) != 1 || w2[0].Ino != 22 {
			t.Fatalf("after a restart: placed %+v waiting %+v", p2, w2)
		}
		// A commit that indexed the path settles both.
		m.adoptSettled(m.adoptSnapshot(), []string{"d/f.bin"})
		if all := m.adoptSnapshot(); len(all) != 0 {
			t.Fatalf("records left after settling: %+v", all)
		}
	})

	t.Run("the new copy lands and takes the path", func(t *testing.T) {
		m := newTestMount(t, 4*BlockSize)
		m.Adopt([]AdoptEntry{logCopy})
		m.Placed([]AdoptEntry{logCopy})
		m.Adopt([]AdoptEntry{syncCopy})
		m.Placed([]AdoptEntry{syncCopy})
		placed, waiting := recs(m)
		if len(placed) != 1 || placed[0].Ino != 22 || len(waiting) != 0 {
			t.Fatalf("placed %+v waiting %+v, want only the sync's copy, in place", placed, waiting)
		}
		if got := m.LogApplied(); len(got) != 1 || got[0].Ino != 21 {
			t.Fatalf("log records %+v: the log's own record must stay", got)
		}
	})

	t.Run("a removal waits until it is made", func(t *testing.T) {
		gone := AdoptEntry{Path: "d/f.bin", Vid: vid, Gone: true}
		again := func(m *Mount) { // as after a restart
			m.adoptMu.Lock()
			m.adopt, m.adoptNext = nil, nil
			m.adoptMu.Unlock()
			adoptStash.Delete(m.adoptStashKey())
			m.takeAdoptStash()
		}
		for _, cold := range []bool{false, true} {
			m := newTestMount(t, 4*BlockSize)
			m.coldReopen = cold
			m.Adopt([]AdoptEntry{logCopy})
			m.Placed([]AdoptEntry{logCopy})
			m.Adopt([]AdoptEntry{gone}) // refused, as far as anyone knows
			again(m)
			if all := m.adoptSnapshot(); len(all) != 2 || all[0].Ino != 21 || all[1] != gone {
				t.Fatalf("cold=%v: records %+v, want the copy's, and the removal's behind it", cold, all)
			}
			m.Placed([]AdoptEntry{gone})
			if all := m.adoptSnapshot(); len(all) != 1 || !all[0].Gone || all[0].PlacedAt == 0 {
				t.Fatalf("cold=%v: records %+v, want the removal alone, made", cold, all)
			}
			m.Adopt([]AdoptEntry{syncCopy}) // on its way
			again(m)
			if all := m.adoptSnapshot(); len(all) != 2 || !all[0].Gone || (all[0].PlacedAt == 0) != cold || all[1].Ino != 22 {
				t.Fatalf("cold=%v: records %+v, want the removal's, and the copy's behind it", cold, all)
			}
		}
	})

	t.Run("a removal restored before the copy waits behind it too", func(t *testing.T) {
		m, gone, there := newTestMount(t, 4*BlockSize), AdoptEntry{Path: "d/f.bin", Vid: vid, Gone: true}, logCopy
		there.PlacedAt = 7
		m.Adopt([]AdoptEntry{gone, there})
		if all := m.adoptSnapshot(); len(all) != 2 || all[0] != there || all[1] != gone {
			t.Fatalf("records %+v, want the copy's, and the removal's behind it", all)
		}
	})

	t.Run("a removal of what is there again is not made yet", func(t *testing.T) {
		m := newTestMount(t, 4*BlockSize)
		for _, at := range []int64{0, 7} { // the same removal, and one of another time
			gone := AdoptEntry{Path: "d/f.bin", Vid: vid, Gone: true, LogAt: at}
			m.Adopt([]AdoptEntry{gone})
			m.Placed([]AdoptEntry{gone})
			gone.LogAt = 0
			m.Adopt([]AdoptEntry{gone})
			if all := m.adoptSnapshot(); len(all) != 1 || all[0] != gone {
				t.Fatalf("records %+v, want the last removal's, not made", all)
			}
		}
	})

	t.Run("a commit that saw only the old record leaves the new one", func(t *testing.T) {
		m := newTestMount(t, 4*BlockSize)
		m.Adopt([]AdoptEntry{logCopy})
		m.Placed([]AdoptEntry{logCopy})
		sent := m.adoptSnapshot()
		m.Adopt([]AdoptEntry{syncCopy})
		m.adoptSettled(sent, []string{"d/f.bin"})
		if all := m.adoptSnapshot(); len(all) != 1 || all[0].Ino != 22 {
			t.Fatalf("records %+v, want the sync's copy alone", all)
		}
	})

	t.Run("concurrent", func(t *testing.T) {
		m := newTestMount(t, 4*BlockSize)
		var wg sync.WaitGroup
		for i := 0; i < 8; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for k := 0; k < 200; k++ {
					m.Adopt([]AdoptEntry{logCopy})
					m.Placed([]AdoptEntry{logCopy})
					m.Adopt([]AdoptEntry{syncCopy})
					_ = m.adoptSnapshot()
					if k%7 == 0 {
						m.adoptSettled(m.adoptSnapshot(), []string{"d/f.bin"})
					}
				}
			}()
		}
		wg.Wait()
	})
}

// The folders a sync or the change log made stay known until a commit
// indexes them, however old their log records get: the drive log's rmdir
// tells by them whether the guest's folder is the writer's.
func TestAdoptedFoldersLastUntilACommitSettlesThem(t *testing.T) {
	const vid = "01J0000000000000000000000A"
	m := newTestMount(t, 4*BlockSize)
	m.Adopt([]AdoptEntry{
		{Path: "d", Vid: vid, Dir: true, Ino: 12, LogAt: time.Now().Add(-time.Hour).UnixMilli()},
		{Path: "gone", Vid: vid, Dir: true, Gone: true},
		{Path: "f", Vid: vid, Size: 1, MtimeMs: 1, Ino: 13},
	})
	got := m.AdoptedFolders()
	if len(got) != 1 || got[0].Path != "d" || got[0].Ino != 12 {
		t.Fatalf("folders %+v, want d alone", got)
	}
	m.adoptSettled(m.adoptSnapshot(), []string{"d"})
	if got := m.AdoptedFolders(); len(got) != 0 {
		t.Fatalf("settled folder still listed: %+v", got)
	}
}

// goLoop runs one of the daemon's background loops (flushedLoop, fastAckLoop) for a test and stops it before
// the test's temp dir goes: the cleanup cancels the daemon, waits for the loop to return, then for every
// behind run still writing (d.behindRuns). Left running, they wrote into the data directory while
// t.TempDir removed it: TestBehindIndexPagesUploadBesideThePins failed the Dev host roll for 50f4cae9c
// (2026-11-18 18:57, run 44374396931) with "TempDir RemoveAll cleanup: ... maps: directory not empty".
// Call it after the mount is made, so this cleanup runs before the temp dir's.
func goLoop(t testing.TB, d *Daemon, loop func()) {
	t.Helper()
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		loop()
	}()
	t.Cleanup(func() {
		d.cancel()
		wg.Wait()
		// A run a test holds on purpose (a gated chunker) may never return: bounded, it logs instead of
		// hanging the package to its 18-minute timeout.
		done := make(chan struct{})
		go func() { d.behindRuns.Wait(); close(done) }()
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			t.Logf("goLoop cleanup: a behind run still running 10 s after the daemon stopped")
		}
	})
}
