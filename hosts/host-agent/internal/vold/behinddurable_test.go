//go:build linux

package vold

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"math/rand"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/regionalcache"
)

// outageStore is a block store whose PUTs fail while down (an S3 outage).
type outageStore struct {
	BlockStore
	down atomic.Bool
}

func (s *outageStore) Put(ctx context.Context, org string, raw []byte) (string, bool, error) {
	if s.down.Load() {
		return "", false, errors.New("503 SlowDown")
	}
	return s.BlockStore.Put(ctx, org, raw)
}

// outageChunkStore is chunkStore with the same outage (its recipe reads
// stay).
type outageChunkStore struct {
	chunkStore
	down atomic.Bool
}

func (s *outageChunkStore) Put(ctx context.Context, org string, raw []byte) (string, bool, error) {
	if s.down.Load() {
		return "", false, errors.New("503 SlowDown")
	}
	return s.chunkStore.Put(ctx, org, raw)
}

// raceCP runs before (when set) ahead of each SubmitCommit.
type raceCP struct {
	*shedCP
	mu     sync.Mutex
	before func()
}

func (c *raceCP) SubmitCommit(ctx context.Context, r CommitReq) (CommitResp, error) {
	c.mu.Lock()
	f := c.before
	c.before = nil
	c.mu.Unlock()
	if f != nil {
		f()
	}
	return c.shedCP.SubmitCommit(ctx, r)
}

// markersOf are the shas the markers on disk name for a commit, any try.
func markersOf(t *testing.T, d *Daemon, commitID string) (files int, shas map[string]bool) {
	t.Helper()
	shas = map[string]bool{}
	ents, _ := os.ReadDir(filepath.Join(d.cfg.DataDir, "s3pending"))
	for _, e := range ents {
		key, ok := strings.CutPrefix(e.Name(), "c.")
		if !ok {
			continue
		}
		if id, ok := markerCommit(key); !ok || id != commitID {
			continue
		}
		var mk fastAckMarker
		b, err := os.ReadFile(filepath.Join(d.cfg.DataDir, "s3pending", e.Name()))
		if errors.Is(err, os.ErrNotExist) {
			// Removed between the listing and the read: its PUTs landed, which is
			// what a caller polling for "markers gone" waits for. CI 2026-11-17
			// (run 43993253865) failed TestFastAckRetriedCommitKeepsItsOwnMarker here.
			continue
		}
		if err != nil || json.Unmarshal(b, &mk) != nil {
			t.Fatalf("marker %s: %v", e.Name(), err)
		}
		files++
		for _, s := range mk.Shas {
			shas[s] = true
		}
	}
	return files, shas
}

// A marker listed and then removed before markersOf reads it is gone, not a
// failure: a dangling link is listed by ReadDir and is ENOENT to ReadFile,
// the same as a marker the flusher deletes between the two calls.
func TestMarkersOfSkipsAMarkerRemovedWhileListing(t *testing.T) {
	d := &Daemon{cfg: Config{DataDir: t.TempDir()}}
	dir := filepath.Join(d.cfg.DataDir, "s3pending")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	const id = "vc_01M7KGXARQZ86D1PBJWZJEVHAW"
	if err := os.Symlink(filepath.Join(dir, "gone"), filepath.Join(dir, "c."+id+".1")); err != nil {
		t.Fatal(err)
	}
	if files, shas := markersOf(t, d, id); files != 0 || len(shas) != 0 {
		t.Fatalf("a removed marker counted: files=%d shas=%v", files, shas)
	}
}

func shortStuck(t *testing.T) {
	t.Helper()
	ot, or, of, om, oe := behindTries, behindRetry, behindStuckFirst, behindStuckMax, behindRepinEvery
	behindTries, behindRetry, behindStuckFirst, behindStuckMax, behindRepinEvery = 1, time.Millisecond, 5*time.Millisecond, 20*time.Millisecond, 10*time.Millisecond
	t.Cleanup(func() {
		behindTries, behindRetry, behindStuckFirst, behindStuckMax, behindRepinEvery = ot, or, of, om, oe
	})
}

// An acknowledged format 2 commit whose chunk write and whole-block fallback
// both fail (S3 away for longer than a round) is never dropped: it stays on
// the books and its marker on disk, its blocks pinned on L1 and their L2
// pins extended, the stuck alert raised, and it goes on in rounds until S3
// is back. Then the blocks are stored, reported flushed, and let go.
func TestBehindJobRidesOutAnS3Outage(t *testing.T) {
	shortStuck(t)
	const size = 8 * BlockSize
	ctx := context.Background()
	r := newBehindRig(t, size)
	l2 := newPinL2()
	r.m.d.cfg.L2 = l2
	r.m.d.l2 = newL2Tier(r.m.d.ctx, l2)
	st := &outageChunkStore{chunkStore: chunkStore{r.ms}}
	r.m.d.cfg.Store = st
	var alerts atomic.Int32
	r.m.d.cfg.Alert = func(err error, tags map[string]string) {
		if tags["where"] == "vold.behind_commit_stuck" {
			alerts.Add(1)
		}
	}
	if err := r.m.writeAt(ctx, behindTextBytes(rand.New(rand.NewSource(81)), 2*BlockSize+300), BlockSize); err != nil {
		t.Fatal(err)
	}
	r.ch.failAll.Store(true)
	st.down.Store(true)
	e := takeEpoch(t, r.m)
	if _, err := r.m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	pending := r.cp.reqs[0].PendingBlocks
	if len(pending) != 3 {
		t.Fatalf("pending %d", len(pending))
	}
	// Rounds go by: the chunk write and the whole store keep failing.
	eventually(t, "several rounds of a stuck job", func() bool { return r.ch.calls.Load() >= 4 && alerts.Load() >= 1 })
	if n, b := r.m.d.BehindBacklog(); n != 1 || b != 3*BlockSize {
		t.Fatalf("the stuck job left the books: %d commits, %d bytes", n, b)
	}
	if _, err := os.Stat(r.m.d.markerPath(e.commitID)); err != nil {
		t.Fatalf("marker of the stuck job: %v", err)
	}
	if r.m.d.l1.PinnedBytes() != 3*BlockSize {
		t.Fatalf("L1 pins %d bytes, want the 3 blocks", r.m.d.l1.PinnedBytes())
	}
	// The L2 pins keep moving out while it waits.
	eventually(t, "the L2 pins extended while stuck", func() bool {
		l2.pmu.Lock()
		defer l2.pmu.Unlock()
		for _, sha := range pending {
			if l2.extends[regionalcache.VolKey("org", sha)] < 3 {
				return false
			}
		}
		return true
	})
	for _, sha := range pending {
		if u, ok := l2.pinned("org", sha); !ok || time.Until(u) < fastAckPinFor-time.Minute {
			t.Fatalf("block %s pinned until %v", sha, u)
		}
	}
	// S3 comes back. (A round under way may store the blocks whole.)
	st.down.Store(false)
	r.ch.failAll.Store(false)
	r.waitIdle(t)
	r.waitFlushed(t, e.commitID, len(pending))
	for _, sha := range pending {
		if whole, _ := r.ms.Has(ctx, "org", sha); !r.hasRecipe(sha) && !whole {
			t.Fatalf("block %s is not in the store after the outage", sha)
		}
	}
	if _, err := os.Stat(r.m.d.markerPath(e.commitID)); !os.IsNotExist(err) {
		t.Fatalf("marker left after the job: %v", err)
	}
	if r.m.d.l1.PinnedBytes() != 0 {
		t.Fatalf("%d bytes still pinned", r.m.d.l1.PinnedBytes())
	}
}

// Format 1 fast-acked blocks waiting for S3 keep their L2 pins from running
// out: not only the PUTs a worker is retrying, but every block still queued
// (here no worker runs at all while S3 is away).
func TestFastAckQueuedBlocksKeepTheirL2Pins(t *testing.T) {
	old := behindRepinEvery
	behindRepinEvery = 10 * time.Millisecond
	t.Cleanup(func() { behindRepinEvery = old })
	m := newTestMount(t, 2*BlockSize)
	d := m.d
	d.cfg.CP = newFastCP()
	st := &outageStore{BlockStore: d.cfg.Store}
	st.down.Store(true)
	d.cfg.Store = st
	l2 := newPinL2()
	d.cfg.L2 = l2
	d.l2 = newL2Tier(d.ctx, l2)
	d.s3Queue = make(chan fastAckPut) // nothing drains it yet: every block waits
	if err := os.MkdirAll(filepath.Join(d.cfg.DataDir, "s3pending"), 0o700); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	var shas []string
	for i := byte(1); i <= 5; i++ {
		raw := bytes.Repeat([]byte{i, 40}, BlockSize/2)
		sha := sum(raw).String()
		if _, err := d.fastAckBlockUntil(ctx, "org", sha, raw, time.Now().Add(time.Minute)); err != nil {
			t.Fatal("not fast-acked")
		}
		shas = append(shas, sha)
	}
	keyA, err := d.recordFastAck("vc_fa_qa", "org", shas[:3])
	if err != nil {
		t.Fatal(err)
	}
	keyB, err := d.recordFastAck("vc_fa_qb", "org", shas[3:])
	if err != nil {
		t.Fatal(err)
	}
	d.trackFastAck(keyA, "vc_fa_qa", "org", shas[:3], nil)
	d.trackFastAck(keyB, "vc_fa_qb", "org", shas[3:], nil)
	// The node loses one block meanwhile: it is written to it again.
	l2.mu.Lock()
	delete(l2.m, regionalcache.VolKey("org", shas[4]))
	l2.mu.Unlock()
	eventually(t, "every queued block's L2 pin extended", func() bool {
		for _, s := range shas {
			if u, ok := l2.pinned("org", s); !ok || time.Until(u) < 30*time.Minute {
				return false
			}
		}
		return true
	})
	if b, err := l2.Get(ctx, regionalcache.VolKey("org", shas[4])); err != nil || len(b) == 0 {
		t.Fatalf("the lost block was not written to the node again: %v", err)
	}
	st.down.Store(false)
	go d.fastAckLoop()
	eventually(t, "the blocks stored and the markers gone", func() bool {
		for _, k := range []string{keyA, keyB} {
			if _, err := os.Stat(d.markerPath(k)); !os.IsNotExist(err) {
				return false
			}
		}
		for _, s := range shas {
			if ok, _ := st.Has(ctx, "org", s); !ok {
				return false
			}
		}
		return true
	})
}

// A behind job whose chunk write is answered volume_not_found for a volume
// that still exists ("volume has no head") keeps the job: its blocks reach
// the store (whole) before they are reported flushed. Only a deleted volume
// drops it.
func TestBehindJobKeepsBlocksOnANotDeletedVolumeAnswer(t *testing.T) {
	old, oldRetry := behindTries, behindRetry
	behindTries, behindRetry = 2, time.Millisecond
	t.Cleanup(func() { behindTries, behindRetry = old, oldRetry })
	for name, c := range map[string]struct {
		msg    string
		stored bool
	}{
		"no head": {`status=404 body={"error":"volume has no head","code":"volume_not_found"}`, true},
		"deleted": {`status=404 body={"error":"volume was deleted","code":"volume_not_found"}`, false},
	} {
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			r := newBehindRig(t, 6*BlockSize)
			e404 := errors.New(c.msg)
			r.ch.failWith.Store(&e404)
			if err := r.m.writeAt(ctx, behindTextBytes(rand.New(rand.NewSource(85)), BlockSize+100), BlockSize); err != nil {
				t.Fatal(err)
			}
			e := takeEpoch(t, r.m)
			if _, err := r.m.commitEpoch(ctx, e); err != nil {
				t.Fatal(err)
			}
			pending := r.cp.reqs[0].PendingBlocks
			if len(pending) == 0 {
				t.Fatal("not acknowledged before the chunk write")
			}
			r.waitIdle(t)
			for _, s := range pending {
				whole, _ := r.ms.Has(ctx, "org", s)
				if whole != c.stored {
					t.Fatalf("block %s stored whole: %v, want %v", s, whole, c.stored)
				}
			}
			if c.stored {
				r.waitFlushed(t, e.commitID, len(pending))
			}
			if _, err := os.Stat(r.m.d.markerPath(e.commitID)); !os.IsNotExist(err) {
				t.Fatalf("marker left: %v", err)
			}
		})
	}
}

// A format 1 fast-acked block whose S3 PUT keeps failing keeps its L2 pin
// from running out.
func TestFastAckPutExtendsTheL2PinWhileItRetries(t *testing.T) {
	old := behindRepinEvery
	behindRepinEvery = 10 * time.Millisecond
	t.Cleanup(func() { behindRepinEvery = old })
	m := newTestMount(t, 2*BlockSize)
	d := m.d
	cp := newFastCP()
	d.cfg.CP = cp
	st := &outageStore{BlockStore: d.cfg.Store}
	st.down.Store(true)
	d.cfg.Store = st
	l2 := newPinL2()
	d.cfg.L2 = l2
	d.l2 = newL2Tier(d.ctx, l2)
	if err := os.MkdirAll(filepath.Join(d.cfg.DataDir, "s3pending"), 0o700); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	raw := bytes.Repeat([]byte{7}, BlockSize)
	sha := sum(raw).String()
	// Pinned on the node for a minute only: the PUT outlasts it.
	if _, err := d.fastAckBlockUntil(ctx, "org", sha, raw, time.Now().Add(time.Minute)); err != nil {
		t.Fatal("not fast-acked")
	}
	key, err := d.recordFastAck("vc_fa_pin", "org", []string{sha})
	if err != nil {
		t.Fatal(err)
	}
	go d.fastAckLoop()
	go d.flushedLoop()
	d.trackFastAck(key, "vc_fa_pin", "org", []string{sha}, nil)
	eventually(t, "the L2 pin extended while the PUT fails", func() bool {
		u, ok := l2.pinned("org", sha)
		return ok && time.Until(u) > 30*time.Minute
	})
	if _, err := os.Stat(d.markerPath(key)); err != nil {
		t.Fatalf("marker gone while the PUT fails: %v", err)
	}
	st.down.Store(false)
	eventually(t, "the block stored and its marker gone", func() bool {
		_, merr := os.Stat(d.markerPath(key))
		ok, _ := st.Has(ctx, "org", sha)
		return ok && os.IsNotExist(merr)
	})
}

// A format 2 try whose submit failed after it was sent leaves a job running;
// the next try of the same commit records its own marker and job file. The
// first job ending while the second try waits on its submit must not take
// the second's marker: a restart before the second job ran finds it, pins
// the blocks and runs the job.
func TestBehindRetriedCommitKeepsItsOwnMarker(t *testing.T) {
	shortRetries(t, 150*time.Millisecond)
	const size = 8 * BlockSize
	ctx := context.Background()
	r := newBehindRig(t, size)
	m := r.m
	cp := &raceCP{shedCP: &shedCP{fastCP: r.cp}}
	m.d.cfg.CP = cp
	if err := m.writeAt(ctx, behindTextBytes(rand.New(rand.NewSource(82)), 2*BlockSize), 2*BlockSize); err != nil {
		t.Fatal(err)
	}
	e := takeEpoch(t, m)
	r.ch.hold(e.commitID) // the first try's job waits
	cp.shedCP.mu.Lock()
	cp.shedCP.submitErrs = []error{errForever}
	cp.shedCP.mu.Unlock()
	if _, err := m.commitEpoch(ctx, e); err == nil {
		t.Fatal("the first try landed")
	}
	if n, _ := m.d.BehindBacklog(); n != 1 {
		t.Fatalf("a try whose submit was sent left %d jobs, want 1", n)
	}
	cp.shedCP.mu.Lock()
	cp.shedCP.submitErrs = nil
	cp.shedCP.mu.Unlock()
	// While the second try waits on its submit, the first job ends, and the
	// daemon stops before the second job starts (no job starts on its own).
	cp.mu.Lock()
	cp.before = func() {
		r.ch.letGo()
		r.waitIdle(t)
		m.d.behindS.mu.Lock()
		m.d.behindS.manual = true
		m.d.behindS.mu.Unlock()
	}
	cp.mu.Unlock()
	if _, err := m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	pending := r.cp.reqs[len(r.cp.reqs)-1].PendingBlocks
	if len(pending) != 2 {
		t.Fatalf("pending %d", len(pending))
	}
	files, named := markersOf(t, m.d, e.commitID)
	if files != 1 {
		t.Fatalf("%d markers of the commit after the first job ended, want the second try's", files)
	}
	for _, s := range pending {
		if !named[s] {
			t.Fatalf("pending block %s is in no marker: a restart would not pin it", s)
		}
	}
	pins := 0
	for _, p := range pendingPins(m.d.cfg.DataDir) {
		if named[p[1]] {
			pins++
		}
	}
	if pins != len(pending) {
		t.Fatalf("a restart pins %d of %d pending blocks", pins, len(pending))
	}
	// The restart runs the second try's job.
	m.d.behindS.mu.Lock()
	m.d.behindS.runs, m.d.behindS.bytes, m.d.behindS.manual = nil, 0, false
	m.d.behindS.mu.Unlock()
	m.d.requeueFastAck()
	r.waitIdle(t)
	r.waitFlushed(t, e.commitID, len(pending))
	for _, s := range pending {
		if !r.hasRecipe(s) {
			t.Fatalf("block %s has no recipe after the restart", s)
		}
	}
	if files, _ := markersOf(t, m.d, e.commitID); files != 0 {
		t.Fatalf("%d markers left", files)
	}
	if ents, _ := os.ReadDir(m.d.behindDir()); len(ents) != 0 {
		t.Fatalf("%d job files left", len(ents))
	}
}

// The same race for format 1: the first try's PUTs land while the second try
// waits on its submit; the second try's marker stays until its own PUTs
// land (S3 is away for them meanwhile).
func TestFastAckRetriedCommitKeepsItsOwnMarker(t *testing.T) {
	shortRetries(t, 150*time.Millisecond)
	m, fcp, _ := newFastMount(t, 8*BlockSize, true)
	l2 := &memL2{m: map[string][]byte{}}
	m.d.cfg.L2 = l2
	m.d.l2 = newL2Tier(m.d.ctx, l2)
	m.st.Policy.L2, m.st.Policy.FastAck = true, true
	st := &outageStore{BlockStore: m.d.cfg.Store}
	m.d.cfg.Store = st
	m.d.s3Queue = make(chan fastAckPut, 64)
	cp := &raceCP{shedCP: &shedCP{fastCP: fcp}}
	m.d.cfg.CP = cp
	go m.d.flushedLoop()
	ctx := context.Background()
	if err := m.writeAt(ctx, behindTextBytes(rand.New(rand.NewSource(83)), 2*BlockSize), BlockSize); err != nil {
		t.Fatal(err)
	}
	e := takeEpoch(t, m)
	cp.shedCP.mu.Lock()
	cp.shedCP.submitErrs = []error{errForever}
	cp.shedCP.mu.Unlock()
	if _, err := m.commitEpoch(ctx, e); err == nil {
		t.Fatal("the first try landed")
	}
	cp.shedCP.mu.Lock()
	cp.shedCP.submitErrs = nil
	cp.shedCP.mu.Unlock()
	firstDone := func() bool {
		m.d.faMu.Lock()
		defer m.d.faMu.Unlock()
		return len(m.d.fa) == 0
	}
	cp.mu.Lock()
	cp.before = func() {
		go m.d.fastAckLoop()
		eventually(t, "the first try's PUTs", firstDone)
		st.down.Store(true)
	}
	cp.mu.Unlock()
	if _, err := m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	pending := fcp.reqs[len(fcp.reqs)-1].PendingBlocks
	if len(pending) == 0 {
		t.Fatal("not fast-acked")
	}
	_, named := markersOf(t, m.d, e.commitID)
	for _, s := range pending {
		if !named[s] {
			t.Fatalf("pending block %s is in no marker while its PUT waits", s)
		}
	}
	st.down.Store(false)
	eventually(t, "the second try's PUTs and its marker gone", func() bool {
		files, _ := markersOf(t, m.d, e.commitID)
		return files == 0 && firstDone()
	})
	for _, s := range pending {
		if ok, _ := st.Has(ctx, "org", s); !ok {
			t.Fatalf("block %s not in the store", s)
		}
	}
	if m.d.l1.PinnedBytes() != 0 {
		t.Fatalf("%d bytes still pinned", m.d.l1.PinnedBytes())
	}
}

// A try that records its job but never sends its submit (the intent cannot
// be opened) starts no job: the control plane holds no rows for it. Its pins
// and files go, and the next try records under the commit id again.
func TestBehindTryThatNeverSubmittedLeavesNoJob(t *testing.T) {
	shortRetries(t, 150*time.Millisecond)
	ctx := context.Background()
	r := newBehindRig(t, 8*BlockSize)
	m := r.m
	m.st.Policy.InlineMeta = false // the intent opens at once, before the submit
	cp := &raceCP{shedCP: &shedCP{fastCP: r.cp}}
	m.d.cfg.CP = cp
	if err := m.writeAt(ctx, behindTextBytes(rand.New(rand.NewSource(84)), 2*BlockSize), 0); err != nil {
		t.Fatal(err)
	}
	e := takeEpoch(t, m)
	errs := make([]error, 100000)
	for i := range errs {
		errs[i] = errBusy
	}
	cp.shedCP.mu.Lock()
	cp.shedCP.beginErrs = errs
	cp.shedCP.mu.Unlock()
	if _, err := m.commitEpoch(ctx, e); err == nil {
		t.Fatal("the try landed without an intent")
	}
	if cp.shedCP.submitted() != 0 {
		t.Fatalf("%d submits sent", cp.shedCP.submitted())
	}
	if n, b := m.d.BehindBacklog(); n != 0 || b != 0 {
		t.Fatalf("a try that never submitted left %d jobs (%d bytes)", n, b)
	}
	if files, _ := markersOf(t, m.d, e.commitID); files != 0 {
		t.Fatalf("%d markers left", files)
	}
	if ents, _ := os.ReadDir(m.d.behindDir()); len(ents) != 0 {
		t.Fatalf("%d job files left", len(ents))
	}
	if m.d.l1.PinnedBytes() != 0 {
		t.Fatalf("%d bytes still pinned", m.d.l1.PinnedBytes())
	}
	cp.shedCP.mu.Lock()
	cp.shedCP.beginErrs = nil
	cp.shedCP.mu.Unlock()
	if _, err := m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	r.waitIdle(t)
	r.waitFlushed(t, e.commitID, len(r.cp.reqs[len(r.cp.reqs)-1].PendingBlocks))
}

// Marker keys: the commit id first, then numbered while one is in use; a
// key that is not one is refused.
func TestMarkerKeys(t *testing.T) {
	m := newTestMount(t, BlockSize)
	d := m.d
	if err := os.MkdirAll(filepath.Join(d.cfg.DataDir, "s3pending"), 0o700); err != nil {
		t.Fatal(err)
	}
	k0 := d.markerKey("vc_a")
	k1 := d.markerKey("vc_a")
	if k0 != "vc_a" || k1 != "vc_a.1" {
		t.Fatalf("keys %q %q", k0, k1)
	}
	d.dropMarkerKey(k0)
	if err := os.WriteFile(d.markerPath("vc_a"), []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	if k := d.markerKey("vc_a"); k != "vc_a.2" {
		t.Fatalf("a key on disk was reused: %q", k)
	}
	for key, want := range map[string]string{"vc_a": "vc_a", "vc_a.3": "vc_a", "vc_a.0": "", "vc_a.x": "", "vc_a.01": "", "": ""} {
		got, ok := markerCommit(key)
		if got != want || ok != (want != "") {
			t.Fatalf("markerCommit(%q) = %q %v", key, got, ok)
		}
	}
}
