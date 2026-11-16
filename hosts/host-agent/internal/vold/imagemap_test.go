package vold

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// segStore is a fake object store of map segments that counts fetches.
type segStore struct {
	mu      sync.Mutex
	bodies  map[string][]byte
	fetches map[string]int
	delay   time.Duration
	fail    atomic.Bool
}

func newSegStore() *segStore {
	return &segStore{bodies: map[string][]byte{}, fetches: map[string]int{}}
}

func (s *segStore) fetch(ctx context.Context, sha string) ([]byte, error) {
	s.mu.Lock()
	s.fetches[sha]++
	b, ok := s.bodies[sha]
	d := s.delay
	s.mu.Unlock()
	if d > 0 {
		select {
		case <-time.After(d):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	if s.fail.Load() {
		return nil, errors.New("store down")
	}
	if !ok {
		return nil, fmt.Errorf("no segment %s", sha)
	}
	return b, nil
}

func (s *segStore) total() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, c := range s.fetches {
		n += c
	}
	return n
}

// testBlockSha is a distinct non-zero sha for block blk.
func testBlockSha(blk int64) Sha {
	var s Sha
	for i := 0; i < 8; i++ {
		s[i] = byte(blk >> (8 * i))
	}
	s[31] = 0xA5
	return s
}

// storeImage describes blocks (nb of them, data where hasData says) as
// stored segments and returns the descriptor.
func storeImage(t *testing.T, st *segStore, nb int64, hasData func(blk int64) bool) *ImageDesc {
	t.Helper()
	blocks := make([]Sha, nb)
	for b := range blocks {
		if hasData(int64(b)) {
			blocks[b] = testBlockSha(int64(b))
		}
	}
	desc, bodies, err := imageOf(blocks).Describe(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	for _, b := range bodies {
		st.bodies[sum(b).String()] = b
	}
	return desc
}

func lazyMap(desc *ImageDesc, c *segCache, st *segStore) *ImageMap {
	return newImageMap(desc, &segSource{cache: c, org: "org", fetch: st.fetch})
}

func TestImageMapLoadsOnlyTouchedSegments(t *testing.T) {
	ctx := context.Background()
	st := newSegStore()
	const nb = 10 * SegmentBlocks
	desc := storeImage(t, st, nb, func(b int64) bool { return b%97 == 0 })
	c := newSegCache(1 << 30)
	m := lazyMap(desc, c, st)
	if st.total() != 0 {
		t.Fatalf("open fetched %d segments", st.total())
	}
	for _, blk := range []int64{3 * SegmentBlocks, 3*SegmentBlocks + 97*5} {
		got, err := m.Get(ctx, blk)
		if err != nil {
			t.Fatal(err)
		}
		want := Sha{}
		if blk%97 == 0 {
			want = testBlockSha(blk)
		}
		if got != want {
			t.Fatalf("block %d: %v, want %v", blk, got, want)
		}
	}
	if st.total() != 1 {
		t.Fatalf("%d fetches for one segment", st.total())
	}
	if _, ok := m.Peek(5 * SegmentBlocks); ok {
		t.Fatal("Peek of a segment never read answered")
	}
	// A second mount of the image reads the first one's copy.
	m2 := lazyMap(desc, c, st)
	want, _ := m.Get(ctx, 3*SegmentBlocks)
	if s, ok := m2.Peek(3 * SegmentBlocks); !ok || s != want {
		t.Fatal("a second map of the image does not share the loaded segment")
	}
	if _, err := m2.Get(ctx, 3*SegmentBlocks+1); err != nil || st.total() != 1 {
		t.Fatalf("second map fetched again: %d, %v", st.total(), err)
	}
}

func TestImageMapConcurrentFaultsLoadOnce(t *testing.T) {
	st := newSegStore()
	desc := storeImage(t, st, 2*SegmentBlocks, func(b int64) bool { return true })
	st.delay = 50 * time.Millisecond
	c := newSegCache(1 << 30)
	maps := []*ImageMap{lazyMap(desc, c, st), lazyMap(desc, c, st)}
	var wg sync.WaitGroup
	errs := make(chan error, 64)
	for i := 0; i < 64; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			blk := int64(i * 37 % SegmentBlocks)
			s, err := maps[i%2].Get(context.Background(), blk)
			if err == nil && s != testBlockSha(blk) {
				err = fmt.Errorf("block %d wrong", blk)
			}
			if err != nil {
				errs <- err
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
	if n := st.total(); n != 1 {
		t.Fatalf("64 concurrent faults fetched the segment %d times", n)
	}
}

func TestImageMapLoadSurvivesCallerCancel(t *testing.T) {
	st := newSegStore()
	desc := storeImage(t, st, SegmentBlocks, func(b int64) bool { return true })
	st.delay = 100 * time.Millisecond
	c := newSegCache(1 << 30)
	m := lazyMap(desc, c, st)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Millisecond)
	defer cancel()
	if _, err := m.Get(ctx, 1); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("a caller past its deadline got %v", err)
	}
	if s, err := m.Get(context.Background(), 1); err != nil || s != testBlockSha(1) {
		t.Fatalf("the next caller: %v %v", s, err)
	}
	if n := st.total(); n != 1 {
		t.Fatalf("the first caller's cancellation cost a second fetch (%d)", n)
	}
}

func TestImageMapFailedLoadIsRetried(t *testing.T) {
	st := newSegStore()
	desc := storeImage(t, st, SegmentBlocks, func(b int64) bool { return true })
	c := newSegCache(1 << 30)
	m := lazyMap(desc, c, st)
	st.fail.Store(true)
	short, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	if _, err := m.Get(short, 0); err == nil {
		t.Fatal("a failed fetch read as a block")
	}
	st.fail.Store(false)
	if s, err := m.Get(context.Background(), 0); err != nil || s != testBlockSha(0) {
		t.Fatalf("after the store came back: %v %v", s, err)
	}
}

func TestImageMapRejectsTornSegment(t *testing.T) {
	st := newSegStore()
	desc := storeImage(t, st, SegmentBlocks, func(b int64) bool { return true })
	for sha, b := range st.bodies {
		torn := append([]byte(nil), b...)
		clear(torn[len(torn)/2:]) // a file cut short and zero-filled
		st.bodies[sha] = torn
	}
	m := lazyMap(desc, newSegCache(1<<30), st)
	if _, err := m.Get(context.Background(), SegmentBlocks-1); err == nil {
		t.Fatal("a segment that does not hash to its name was read (its tail as holes)")
	}
}

// TestImageMapCommitEncodesOnlyTouchedSegments: a commit's map copies the
// segments it changes, and Describe encodes those alone, to what a map
// holding every block would describe.
func TestImageMapCommitEncodesOnlyTouchedSegments(t *testing.T) {
	ctx := context.Background()
	st := newSegStore()
	const nb = 10*SegmentBlocks + 100 // a short last segment
	desc := storeImage(t, st, nb, func(b int64) bool { return b%5 == 0 })
	c := newSegCache(1 << 30)
	base := lazyMap(desc, c, st)
	dirty := []int64{2*SegmentBlocks + 1, 2*SegmentBlocks + 5, 7 * SegmentBlocks, nb - 1}
	next := base.Clone()
	if err := next.Own(ctx, dirty); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for i, blk := range dirty {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if i == 2 {
				next.Set(blk, Sha{}) // a block with data becomes a hole
			} else {
				next.Set(blk, testBlockSha(blk+1<<40))
			}
		}()
	}
	wg.Wait()
	got, bodies, err := next.Describe(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(bodies) != 3 {
		t.Fatalf("%d segments encoded, want 3 (2, 7, 10)", len(bodies))
	}
	for i := range got.Segments {
		_, enc := bodies[i]
		if !enc && (got.Segments[i] == nil) != (desc.Segments[i] == nil) || !enc && got.Segments[i] != nil && *got.Segments[i] != *desc.Segments[i] {
			t.Fatalf("segment %d changed without being encoded", i)
		}
	}
	// The reference: every block in memory.
	all := make([]Sha, nb)
	for b := range all {
		all[b], _ = base.Get(ctx, int64(b))
	}
	for i, blk := range dirty {
		if i == 2 {
			all[blk] = Sha{}
		} else {
			all[blk] = testBlockSha(blk + 1<<40)
		}
	}
	want, _, _ := imageOf(all).Describe(ctx)
	if string(got.Canonical()) != string(want.Canonical()) {
		t.Fatalf("image differs from the whole map's:\n got %s\nwant %s", got.Canonical(), want.Canonical())
	}
	// Sealed, the next commit's map reads the new segments through the
	// cache and copies nothing it does not change.
	stored := map[int]bool{}
	for i, b := range bodies {
		st.bodies[sum(b).String()] = b
		stored[i] = true
	}
	next.seal(got, stored)
	after := next.Clone()
	for i := range after.segs {
		if after.segs[i].own.Load() != nil {
			t.Fatalf("segment %d still copied after the seal", i)
		}
	}
	if s, ok := after.Peek(dirty[0]); !ok || s != testBlockSha(dirty[0]+1<<40) {
		t.Fatal("the sealed segment is not in the cache")
	}
	again, b2, err := after.Describe(ctx)
	if err != nil || len(b2) != 0 || string(again.Canonical()) != string(got.Canonical()) {
		t.Fatalf("an unchanged map re-encoded %d segments (%v)", len(b2), err)
	}
}

// TestImageMapUntrustedCountIsRecounted: a descriptor whose nonZeroBlocks
// cannot be right (0 with segments named) is counted again in full.
func TestImageMapUntrustedCountIsRecounted(t *testing.T) {
	ctx := context.Background()
	st := newSegStore()
	desc := storeImage(t, st, 3*SegmentBlocks, func(b int64) bool { return b%3 == 0 })
	want := desc.NonZeroBlocks
	desc.NonZeroBlocks = 0
	m := lazyMap(desc, newSegCache(1<<30), st).Clone()
	if err := m.Own(ctx, []int64{1}); err != nil {
		t.Fatal(err)
	}
	m.Set(1, testBlockSha(1))
	got, _, err := m.Describe(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if got.NonZeroBlocks != want+1 {
		t.Fatalf("nonZeroBlocks %d, want %d", got.NonZeroBlocks, want+1)
	}
}

// TestImageMapGrowShortSegment: a map grown past a short stored segment
// encodes it again at its new length, as a whole map would.
func TestImageMapGrowShortSegment(t *testing.T) {
	ctx := context.Background()
	st := newSegStore()
	const nb = SegmentBlocks + 10
	desc := storeImage(t, st, nb, func(b int64) bool { return true })
	m := lazyMap(desc, newSegCache(1<<30), st)
	if !m.growTo((3*SegmentBlocks + 5) * BlockSize) {
		t.Fatal("did not grow")
	}
	if s, err := m.Get(ctx, nb); err != nil || !s.IsZero() {
		t.Fatalf("grown block: %v %v", s, err)
	}
	got, bodies, err := m.Describe(ctx)
	if err != nil {
		t.Fatal(err)
	}
	all := make([]Sha, 3*SegmentBlocks+5)
	for b := int64(0); b < nb; b++ {
		all[b] = testBlockSha(b)
	}
	want, _, _ := imageOf(all).Describe(ctx)
	if string(got.Canonical()) != string(want.Canonical()) || len(bodies) != 1 {
		t.Fatalf("grown image (%d encoded):\n got %s\nwant %s", len(bodies), got.Canonical(), want.Canonical())
	}
}

func TestSegCacheEvictsWithinBudget(t *testing.T) {
	ctx := context.Background()
	st := newSegStore()
	const segs = 12
	desc := storeImage(t, st, segs*SegmentBlocks, func(b int64) bool { return true })
	segBytes := int64(SegmentBlocks * 32)
	c := newSegCache(3 * segBytes)
	m := lazyMap(desc, c, st)
	pins, err := m.Pin(ctx, []int64{0})
	if err != nil {
		t.Fatal(err)
	}
	for i := int64(1); i < segs; i++ {
		if s, err := m.Get(ctx, i*SegmentBlocks); err != nil || s != testBlockSha(i*SegmentBlocks) {
			t.Fatalf("segment %d: %v %v", i, s, err)
		}
	}
	if n, b := c.resident(); b > 3*segBytes || n > 3 {
		t.Fatalf("%d segments, %d bytes resident over a 3-segment budget", n, b)
	}
	if _, ok := m.Peek(0); !ok {
		t.Fatal("a pinned segment was evicted")
	}
	pins.release()
	before := st.total()
	for i := int64(0); i < segs; i++ {
		if s, err := m.Get(ctx, i*SegmentBlocks+7); err != nil || s != testBlockSha(i*SegmentBlocks+7) {
			t.Fatalf("after eviction, segment %d: %v %v", i, s, err)
		}
	}
	if st.total() == before {
		t.Fatal("nothing was evicted")
	}
}

// TestImageMapHoldKeepsSegments: a commit's held base segments read without
// the cache, whatever it evicts.
func TestImageMapHoldKeepsSegments(t *testing.T) {
	ctx := context.Background()
	st := newSegStore()
	desc := storeImage(t, st, 4*SegmentBlocks, func(b int64) bool { return true })
	c := newSegCache(SegmentBlocks * 32)
	m := lazyMap(desc, c, st)
	if err := m.Hold(ctx, []int64{5}); err != nil {
		t.Fatal(err)
	}
	for i := int64(1); i < 4; i++ {
		if _, err := m.Get(ctx, i*SegmentBlocks); err != nil {
			t.Fatal(err)
		}
	}
	if s := m.at(5); s != testBlockSha(5) {
		t.Fatal("held block wrong")
	}
}
