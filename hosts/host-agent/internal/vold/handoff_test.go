//go:build linux

package vold

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// The checkpoint handoff: a commit names the blocks it wrote, and a fresh
// mount of it, on a host that has never read the volume, fetches them in
// parallel as it opens, so the guest's first read of the just-written data
// is served from L1 instead of block by block from the store.
func TestFreshMountPrefetchesTheBlocksItsCommitWrote(t *testing.T) {
	const n, wrote = 64, 40
	ctx := context.Background()
	w, _, objs := newFastMount(t, n*BlockSize, true)
	w.startBootTrace()
	data := map[int64][]byte{}
	for i := range wrote {
		blk := int64(10 + i)
		b := bytes.Repeat([]byte{byte(i), 0xC3, byte(i >> 3)}, BlockSize/3+1)[:BlockSize]
		data[blk] = b
		if err := w.writeAt(ctx, b, blk*BlockSize); err != nil {
			t.Fatal(err)
		}
	}
	res, err := w.commitEpoch(ctx, takeEpoch(t, w))
	if err != nil {
		t.Fatal(err)
	}
	w.trace.wg.Wait()
	ref := *res.Ref

	// Another host: its own L1 and data dir, the same store and objects.
	const lat = 50 * time.Millisecond
	st := newLatStore(lat, 64)
	st.m = w.d.cfg.Store.(*memStore).m
	r := newTestMount(t, n*BlockSize)
	r.d.cfg.Store, r.d.cfg.Objects, r.d.cfg.Lane = st, objs, volimg.WithLane
	for _, sub := range []string{"images", "maps"} {
		if err := os.MkdirAll(filepath.Join(r.d.cfg.DataDir, sub), 0o700); err != nil {
			t.Fatal(err)
		}
		ents, _ := os.ReadDir(filepath.Join(w.d.cfg.DataDir, sub))
		for _, de := range ents {
			b, _ := os.ReadFile(filepath.Join(w.d.cfg.DataDir, sub, de.Name()))
			_ = os.WriteFile(filepath.Join(r.d.cfg.DataDir, sub, de.Name()), b, 0o600)
		}
	}
	r.st.VolumeID, r.st.MountedCommit, r.st.BaseRef, r.st.BaseCommitID = w.st.VolumeID, ref, ref, ref.CommitID
	base := w.ls.Load().base.Clone()
	r.ls.Store(&layerSet{active: r.ls.Load().active, base: base})
	t.Cleanup(func() {
		r.closeTrace()
		r.trace.wg.Wait()
	})
	t0 := time.Now()
	r.startBootTrace()
	waitTrace(t, "the written blocks in L1", func() bool {
		for blk := range data {
			if !r.d.l1.Has("org", base.At(blk).String()) {
				return false
			}
		}
		return true
	})
	// One at a time they would take at least wrote x lat (2 s): every fetch
	// sleeps lat. Idle, the prefetch takes a few rounds of lat; a loaded CI
	// runner took 833 ms. Half the serial floor still proves the fetches
	// overlapped without failing on a busy runner.
	if el := time.Since(t0); el > wrote*lat/2 {
		t.Fatalf("prefetch took %s: not parallel", el)
	}
	for blk, want := range data {
		if got := readBlockOf(t, r, blk); !bytes.Equal(got, want[8192:8192+4096]) {
			t.Fatalf("block %d reads wrong bytes", blk)
		}
	}
	if c := r.coldReads.Load(); c != 0 {
		t.Fatalf("%d cold reads of the written blocks, want 0", c)
	}
	if g := st.gets.Load(); g != wrote {
		t.Fatalf("%d store reads, want %d (one per written block)", g, wrote)
	}
}

// A mount's commits name what the mount wrote, newest commit first, then
// what the commit it opened had: a reader that writes a little (a log, ext4's
// own updates) still hands its writer's file on to the next mount.
func TestCommitRecentBlocksFollowTheLineage(t *testing.T) {
	ctx := context.Background()
	m, _, objs := newFastMount(t, 16*BlockSize, true)
	m.startBootTrace()
	commit := func(blks ...int64) []int64 {
		t.Helper()
		for _, b := range blks {
			if err := m.writeAt(ctx, bytes.Repeat([]byte{byte(b) + 1}, 4096), b*BlockSize); err != nil {
				t.Fatal(err)
			}
		}
		res, err := m.commitEpoch(ctx, takeEpoch(t, m))
		if err != nil {
			t.Fatal(err)
		}
		m.trace.wg.Wait()
		raw, err := objs.get(res.CommitID + "/" + traceFile)
		if err != nil {
			t.Fatalf("commit %s has no trace: %v", res.CommitID, err)
		}
		doc, err := decodeTrace(raw)
		if err != nil {
			t.Fatal(err)
		}
		return doc.Recent
	}
	// The image the mount opened at: blocks 2 and 9 written, by its writer.
	commit(9, 2)
	m.trace.mu.Lock()
	m.trace.own, m.trace.inheritedRecent = nil, []int64{9, 2}
	m.trace.mu.Unlock()
	if got := commit(5, 3); !slices.Equal(got, []int64{3, 5, 9, 2}) {
		t.Fatalf("first commit's recent %v", got)
	}
	if got := commit(7, 5); !slices.Equal(got, []int64{5, 7, 3, 9, 2}) {
		t.Fatalf("second commit's recent %v", got)
	}
}

// A commit's first block PUT does not wait for its last block to be
// composed: the upload of a large commit overlaps its compose.
func TestCommitUploadStartsBeforeComposeEnds(t *testing.T) {
	const n = 256
	ctx := context.Background()
	m, _, _ := newFastMount(t, n*BlockSize, true)
	m.d.cfg.Parallelism = 1
	st := &firstPutStore{memStore: memStore{m: map[string][]byte{}}, l1: m.d.l1}
	m.d.cfg.Store = st
	for i := range n {
		if err := m.writeAt(ctx, bytes.Repeat([]byte{byte(i), byte(i >> 8), 7}, BlockSize/3+1)[:BlockSize], int64(i)*BlockSize); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
	if st.atFirst >= n*BlockSize {
		t.Fatalf("the first PUT came after all %d blocks were composed", n)
	}
}

type firstPutStore struct {
	memStore
	l1      *L1
	once    sync.Once
	atFirst int64
}

func (s *firstPutStore) Put(ctx context.Context, org string, raw []byte) (string, bool, error) {
	s.once.Do(func() { s.atFirst = s.l1.Bytes() })
	return s.memStore.Put(ctx, org, raw)
}

// Only a mount that records a boot trace (a fresh open of a whole volume)
// gives its commits one: a root disk's or a sub_path mount's commits store
// no trace.
func TestUntracedMountCommitsCarryNoTrace(t *testing.T) {
	ctx := context.Background()
	m, _, objs := newFastMount(t, 8*BlockSize, true)
	if err := m.writeAt(ctx, bytes.Repeat([]byte{1}, 4096), BlockSize); err != nil {
		t.Fatal(err)
	}
	res, err := m.commitEpoch(ctx, takeEpoch(t, m))
	if err != nil {
		t.Fatal(err)
	}
	m.trace.wg.Wait()
	if _, err := objs.get(res.CommitID + "/" + traceFile); err == nil {
		t.Fatal("an untraced mount's commit stored a trace")
	}
}

// A large format 1 commit charges its upload's buffers to its commit hold
// before it composes; a small one charges nothing.
func TestLargeCommitChargesItsUploadBuffers(t *testing.T) {
	ctx := context.Background()
	m, _, _ := newFastMount(t, 16*BlockSize, true)
	var mu sync.Mutex
	var charged []int64
	m.d.cfg.JournalMemory = func(_ context.Context, n int64) error {
		mu.Lock()
		defer mu.Unlock()
		charged = append(charged, n)
		return nil
	}
	write := func(n int) {
		for i := range n {
			if err := m.writeAt(ctx, bytes.Repeat([]byte{byte(i + 1)}, 4096), int64(i)*BlockSize); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
			t.Fatal(err)
		}
	}
	write(m.d.cfg.Parallelism - 1)
	if len(charged) != 0 {
		t.Fatalf("a small commit charged %v", charged)
	}
	write(2 * m.d.cfg.Parallelism)
	if want := uploadHoldBytes(m.d.cfg.Parallelism); !slices.Equal(charged, []int64{want}) {
		t.Fatalf("charged %v, want [%d]", charged, want)
	}
	// Refused: the commit fails before it composes or uploads anything.
	m.d.cfg.JournalMemory = func(context.Context, int64) error { return errors.New("busy") }
	st := &failStore{memStore: memStore{m: map[string][]byte{}}}
	m.d.cfg.Store = st
	for i := range 2 * m.d.cfg.Parallelism {
		if err := m.writeAt(ctx, bytes.Repeat([]byte{byte(i + 9)}, 4096), int64(i)*BlockSize); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err == nil {
		t.Fatal("a refused hold committed")
	}
	if st.puts.Load() != 0 {
		t.Fatalf("%d PUTs after the hold was refused", st.puts.Load())
	}
}

// failStore is a memStore whose Put can fail, block until its context
// ends, or answer the wrong sha, and whose Get fails for one sha.
type failStore struct {
	memStore
	putErr  error
	block   bool
	wrong   bool
	badGet  string
	puts    atomic.Int64
	running atomic.Int64
	stopped atomic.Int64
}

func (s *failStore) Put(ctx context.Context, org string, raw []byte) (string, bool, error) {
	s.puts.Add(1)
	s.running.Add(1)
	defer s.running.Add(-1)
	switch {
	case s.putErr != nil:
		return "", false, s.putErr
	case s.block:
		<-ctx.Done()
		s.stopped.Add(1)
		return "", false, ctx.Err()
	case s.wrong:
		return strings.Repeat("0", 64), true, nil
	}
	return s.memStore.Put(ctx, org, raw)
}

func (s *failStore) Get(ctx context.Context, org, sha string) ([]byte, error) {
	if sha == s.badGet {
		return nil, errors.New("store down")
	}
	return s.memStore.Get(ctx, org, sha)
}

// failingCommit writes n whole blocks to a fresh mount over st, the last
// one partly, over a base block st cannot read, when composeFails.
func failingCommit(t *testing.T, st *failStore, n int, composeFails bool) (*Mount, *fastCP, error) {
	t.Helper()
	ctx := context.Background()
	m, cp, _ := newFastMount(t, int64(n)*BlockSize, true)
	m.d.cfg.Parallelism = 2
	m.d.cfg.Store = st
	if composeFails {
		old := bytes.Repeat([]byte{0xEE}, BlockSize)
		h, _, _ := st.memStore.Put(ctx, "org", old)
		st.badGet = h
		base := m.ls.Load().base.Clone()
		s, _ := ParseSha(h)
		base.Set(int64(n-1), s)
		m.ls.Store(&layerSet{active: m.ls.Load().active, base: base})
	}
	for i := range n - 1 {
		if err := m.writeAt(ctx, bytes.Repeat([]byte{byte(i), byte(i >> 8), 3}, BlockSize/3+1)[:BlockSize], int64(i)*BlockSize); err != nil {
			t.Fatal(err)
		}
	}
	if err := m.writeAt(ctx, bytes.Repeat([]byte{7}, 4096), int64(n-1)*BlockSize); err != nil {
		t.Fatal(err)
	}
	_, err := m.commitEpoch(ctx, takeEpoch(t, m))
	return m, cp, err
}

// An upload that fails while blocks are still composing fails the commit,
// which submits nothing.
func TestUploadFailureMidComposeFailsTheCommit(t *testing.T) {
	st := &failStore{memStore: memStore{m: map[string][]byte{}}, putErr: errors.New("503 slow down")}
	_, cp, err := failingCommit(t, st, 64, false)
	if err == nil || !strings.Contains(err.Error(), "503 slow down") {
		t.Fatalf("commit: %v, want the PUT's error", err)
	}
	if len(cp.reqs) != 0 {
		t.Fatalf("%d submits after a failed upload", len(cp.reqs))
	}
}

// A compose failure cancels the uploads already running and waits for them:
// the commit fails, submits nothing, and leaves no PUT behind.
func TestComposeFailureCancelsStartedUploads(t *testing.T) {
	st := &failStore{memStore: memStore{m: map[string][]byte{}}, block: true}
	_, cp, err := failingCommit(t, st, 64, true)
	if err == nil || !strings.Contains(err.Error(), "store down") {
		t.Fatalf("commit: %v, want the compose's error", err)
	}
	if len(cp.reqs) != 0 {
		t.Fatalf("%d submits after a failed compose", len(cp.reqs))
	}
	if st.puts.Load() == 0 || st.stopped.Load() != st.puts.Load() || st.running.Load() != 0 {
		t.Fatalf("puts %d, cancelled %d, still running %d", st.puts.Load(), st.stopped.Load(), st.running.Load())
	}
}

// A store that answers a block's PUT with another sha fails the commit.
func TestUploadAnsweredWithAnotherShaFailsTheCommit(t *testing.T) {
	st := &failStore{memStore: memStore{m: map[string][]byte{}}, wrong: true}
	_, cp, err := failingCommit(t, st, 4, false)
	if err == nil || !strings.Contains(err.Error(), "stored as") {
		t.Fatalf("commit: %v, want the sha mismatch", err)
	}
	if len(cp.reqs) != 0 {
		t.Fatalf("%d submits after a mismatched upload", len(cp.reqs))
	}
}

// freshFailStore is a failStore that also takes PutFresh (as the S3 store
// does), answering it like Put.
type freshFailStore struct{ *failStore }

func (s freshFailStore) PutFresh(ctx context.Context, org string, raw []byte) (string, bool, error) {
	return s.Put(ctx, org, raw)
}

// The sha check covers the PutFresh path too.
func TestFreshUploadAnsweredWithAnotherShaFailsTheCommit(t *testing.T) {
	ctx := context.Background()
	st := freshFailStore{&failStore{memStore: memStore{m: map[string][]byte{}}, wrong: true}}
	m, cp, _ := newFastMount(t, 4*BlockSize, true)
	m.d.cfg.Store = st
	if err := m.writeAt(ctx, bytes.Repeat([]byte{5}, 4096), BlockSize); err != nil {
		t.Fatal(err)
	}
	if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err == nil || !strings.Contains(err.Error(), "stored as") {
		t.Fatalf("commit: %v, want the sha mismatch", err)
	}
	if len(cp.reqs) != 0 || st.puts.Load() == 0 {
		t.Fatalf("%d submits, %d PUTs", len(cp.reqs), st.puts.Load())
	}
}
