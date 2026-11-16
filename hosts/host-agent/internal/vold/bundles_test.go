//go:build linux

package vold

import (
	"context"
	"math/rand"
	"sort"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// bundleRecorder is a chunk store that takes recipe bundles: it records what
// the daemon names to it and what it is asked to bundle.
type bundleRecorder struct {
	chunkStore
	mu      sync.Mutex
	gen     uint64
	hints   []int // blocks of each image named
	changed [][]int64
	imgs    [][][32]byte
	block   chan struct{} // when set, PutRecipeBundles waits for it
	put     chan struct{} // signalled on each PutRecipeBundles
}

func (b *bundleRecorder) HintImage(org string, n int, at func(int) [32]byte) uint64 {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.hints = append(b.hints, n)
	return b.gen
}

func (b *bundleRecorder) BundleGen() uint64 {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.gen
}

func (b *bundleRecorder) PutRecipeBundles(ctx context.Context, org string, n int, at func(int) [32]byte, changed []int64) (int, error) {
	if b.block != nil {
		<-b.block
	}
	img := make([][32]byte, n)
	for i := range img {
		img[i] = at(i)
	}
	b.mu.Lock()
	b.imgs = append(b.imgs, img)
	b.changed = append(b.changed, append([]int64(nil), changed...))
	b.mu.Unlock()
	if b.put != nil {
		b.put <- struct{}{}
	}
	return len(changed), nil
}

func (b *bundleRecorder) hintCount() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.hints)
}

// A map segment is named to the store once per hint generation, and only for
// a format 2 mount. A Clone shares its segments' hints; another image is its
// own.
func TestHintBaseOncePerImageAndGeneration(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	rec := &bundleRecorder{chunkStore: chunkStore{volimg.NewMemStore()}}
	m.d.cfg.Store = rec
	base := m.ls.Load().base
	setBlock(t, base, 1, testBlockSha(1))
	m.d.hintBase("org", base, FormatChunked, 0)
	m.d.hintBase("org", base, FormatChunked, 3)
	if rec.hintCount() != 1 || rec.hints[0] != 4 {
		t.Fatalf("hints = %v, want one of the 4-block segment", rec.hints)
	}
	// The store dropped its hints: the image is named again.
	rec.mu.Lock()
	rec.gen++
	rec.mu.Unlock()
	m.d.hintBase("org", base, FormatChunked, 0)
	m.d.hintBase("org", base, FormatChunked, 1)
	if rec.hintCount() != 2 {
		t.Fatalf("hints after a new generation = %d, want 2", rec.hintCount())
	}
	// A Clone carries the hints of the segments it shares.
	m.d.hintBase("org", base.Clone(), FormatChunked, 0)
	if rec.hintCount() != 2 {
		t.Fatalf("hints for a clone = %d, want 2", rec.hintCount())
	}
	// Another image is its own.
	other := EmptyImage(4 * BlockSize)
	setBlock(t, other, 2, testBlockSha(2))
	m.d.hintBase("org", other, FormatChunked, 0)
	if rec.hintCount() != 3 {
		t.Fatalf("hints for a second image = %d, want 3", rec.hintCount())
	}
	// A segment of holes names nothing.
	m.d.hintBase("org", EmptyImage(4*BlockSize), FormatChunked, 0)
	if rec.hintCount() != 3 {
		t.Fatalf("hints for an image of holes = %d, want 3", rec.hintCount())
	}
	// Not format 2, no map, or a store without bundles: nothing, no panic.
	m.d.hintBase("org", EmptyImage(4*BlockSize), 1, 0)
	m.d.hintBase("org", nil, FormatChunked, 0)
	m.d.hintBase("org", EmptyImage(4*BlockSize), FormatChunked, 4)
	m.d.cfg.Store = &memStore{m: map[string][]byte{}}
	m.d.hintBase("org", EmptyImage(4*BlockSize), FormatChunked, 0)
	if rec.hintCount() != 3 {
		t.Fatalf("hints = %d, want 3", rec.hintCount())
	}
}

// A cold read of a format 2 mount names its base image to the store.
func TestColdReadHintsTheBase(t *testing.T) {
	const size = 4 * BlockSize
	ctx := context.Background()
	m, _, _ := newFastMount(t, size, true)
	ms := volimg.NewMemStore()
	rec := &bundleRecorder{chunkStore: chunkStore{ms}}
	m.d.cfg.Store, m.d.cfg.Chunks, m.d.cfg.Index = rec, &testChunker{st: ms}, &fakeIndex{pageBytes: 64}
	m.st.Policy.Format = FormatChunked
	data := make([]byte, BlockSize)
	rand.New(rand.NewSource(9)).Read(data)
	if err := m.writeAt(ctx, data, BlockSize); err != nil {
		t.Fatal(err)
	}
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	m.d.l1.Evict("org", blockAt(t, m.ls.Load().base, 1).String())
	before := rec.hintCount()
	buf := make([]byte, 4096)
	if err := m.readAt(ctx, buf, BlockSize); err != nil {
		t.Fatal(err)
	}
	if rec.hintCount() != before+1 {
		t.Fatalf("a cold read hinted %d times, want 1", rec.hintCount()-before)
	}
}

// A commit that stores recipes has the store bundle the groups it changed,
// from the committed map, after the recipes are stored and off the commit's
// path; a commit that is not format 2 does not.
func TestCommitBundlesItsChangedGroups(t *testing.T) {
	const size = 8 * BlockSize
	ctx := context.Background()
	m, _, _ := newFastMount(t, size, true)
	ms := volimg.NewMemStore()
	rec := &bundleRecorder{chunkStore: chunkStore{ms}, put: make(chan struct{}, 4)}
	m.d.cfg.Store, m.d.cfg.Chunks, m.d.cfg.Index = rec, &testChunker{st: ms}, &fakeIndex{pageBytes: 64}
	m.st.Policy.Format = FormatChunked
	data := make([]byte, 2*BlockSize)
	rand.New(rand.NewSource(7)).Read(data)
	if err := m.writeAt(ctx, data, 2*BlockSize); err != nil {
		t.Fatal(err)
	}
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	select {
	case <-rec.put:
	case <-time.After(10 * time.Second):
		t.Fatal("no bundles were requested")
	}
	rec.mu.Lock()
	defer rec.mu.Unlock()
	got := append([]int64(nil), rec.changed[0]...)
	sort.Slice(got, func(i, j int) bool { return got[i] < got[j] })
	if len(got) != 2 || got[0] != 2 || got[1] != 3 {
		t.Fatalf("changed blocks = %v, want [2 3]", got)
	}
	next := m.ls.Load().base
	if int64(len(rec.imgs[0])) != next.NBlocks() {
		t.Fatalf("image of %d blocks, want %d", len(rec.imgs[0]), next.NBlocks())
	}
	for i, s := range blocksOf(t, next) {
		if rec.imgs[0][i] != [32]byte(s) {
			t.Fatalf("block %d of the bundled image is not the committed map's", i)
		}
	}
}

// Bundling never waits for the commit: while a store holds it, the commit has
// long finished, and a host already writing its limit skips the next.
func TestBundleCommitIsOffThePathAndBounded(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	rec := &bundleRecorder{chunkStore: chunkStore{volimg.NewMemStore()}, block: make(chan struct{}), put: make(chan struct{}, 8)}
	m.d.cfg.Store = rec
	img := EmptyImage(4 * BlockSize)
	slots := cap(bundleSlots)
	for i := 0; i < slots+2; i++ {
		m.d.bundleCommit("org", "vol", img, []int64{1})
	}
	// Only the slots are taken; the others were skipped.
	time.Sleep(100 * time.Millisecond)
	if got := len(bundleSlots); got != slots {
		t.Fatalf("slots in use = %d, want %d", got, slots)
	}
	close(rec.block)
	for i := 0; i < slots; i++ {
		select {
		case <-rec.put:
		case <-time.After(5 * time.Second):
			t.Fatal("a held bundle write never ran")
		}
	}
	time.Sleep(50 * time.Millisecond)
	rec.mu.Lock()
	n := len(rec.changed)
	rec.mu.Unlock()
	if n != slots {
		t.Fatalf("%d bundle writes ran, want %d", n, slots)
	}
	// Nothing changed, no map, or a store without bundles: no work.
	m.d.bundleCommit("org", "vol", img, nil)
	m.d.bundleCommit("org", "vol", nil, []int64{1})
	m.d.cfg.Store = &memStore{m: map[string][]byte{}}
	m.d.bundleCommit("org", "vol", img, []int64{1})
	time.Sleep(50 * time.Millisecond)
	rec.mu.Lock()
	defer rec.mu.Unlock()
	if len(rec.changed) != slots {
		t.Fatalf("extra bundle writes: %d", len(rec.changed))
	}
}
