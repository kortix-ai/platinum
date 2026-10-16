package regionalcache

import (
	"bytes"
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
)

// indexOnly adds n index entries of class without files: liveset and rank
// code never touch the files.
func indexOnly(s *Store, prefix string, n int, class string, at time.Time) []string {
	shas := make([]string, n)
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range shas {
		shas[i] = storeTestSHA([]byte(fmt.Sprintf("%s-%d", prefix, i)))
		s.addEntryLocked(shas[i], 10, at, uint8(chunkclass.Index(class)))
		s.used += 10
	}
	return shas
}

func rankEntries(s *Store, name string) int64 {
	for _, r := range s.Eviction().Ranks {
		if r.Rank == name {
			return r.Entries
		}
	}
	return -1
}

// A stream cut off after its header must not count as applied: the retry of
// the complete stream classifies everything, and the epoch a fetch reports
// (the ?have= the control plane answers 304 to) stays the old one.
func TestTruncatedLivesetDoesNotCommitItsEpoch(t *testing.T) {
	clock := time.Unix(1_800_000_000, 0)
	s, err := NewStore(StoreConfig{Root: t.TempDir(), CapacityBytes: 1 << 30, MaxObjectBytes: 4096, HighWatermark: 0.9, LowWatermark: 0.5, Now: func() time.Time { return clock }}, rawVerifier)
	if err != nil {
		t.Fatal(err)
	}
	live := indexOnly(s, "live", 100, chunkclass.Fill, clock)
	dead := indexOnly(s, "dead", 50, chunkclass.SnapMem, clock)
	stream := encodeTestLiveset(clock.Unix()+60, live)
	ctx := context.Background()
	if _, err := s.ApplyLiveset(ctx, bytes.NewReader(stream[:livesetHeader])); err == nil {
		t.Fatal("a truncated liveset applied without error")
	}
	if got := s.LivesetEpoch(); got != 0 {
		t.Fatalf("a truncated liveset committed epoch %d", got)
	}
	res, err := s.ApplyLiveset(ctx, bytes.NewReader(stream))
	if err != nil {
		t.Fatal(err)
	}
	if res.Checked != len(live)+len(dead) || res.Live != len(live) || res.Dead != len(dead) {
		t.Fatalf("retry of the complete stream: %+v, want %d checked", res, len(live)+len(dead))
	}
	if got := rankEntries(s, "dead"); got != int64(len(dead)) {
		t.Fatalf("dead rank holds %d, want %d", got, len(dead))
	}
}

// When the liveset expires every dead-ranked object goes back to its class
// rank, however many there are.
func TestRerankAllMovesEveryEntryOutOfAnExpiredDeadRank(t *testing.T) {
	var mu sync.Mutex
	clock := time.Unix(1_800_000_000, 0)
	now := func() time.Time { mu.Lock(); defer mu.Unlock(); return clock }
	s, err := NewStore(StoreConfig{Root: t.TempDir(), CapacityBytes: 1 << 30, MaxObjectBytes: 4096, HighWatermark: 0.9, LowWatermark: 0.5, Now: now}, rawVerifier)
	if err != nil {
		t.Fatal(err)
	}
	dead := indexOnly(s, "dead", 10_000, chunkclass.SnapMem, clock)
	other := storeTestSHA([]byte("listed"))
	if _, err := s.ApplyLiveset(context.Background(), bytes.NewReader(encodeTestLiveset(clock.Unix()+60, []string{other}))); err != nil {
		t.Fatal(err)
	}
	if got := rankEntries(s, "dead"); got != int64(len(dead)) {
		t.Fatalf("dead rank holds %d before expiry, want %d", got, len(dead))
	}
	mu.Lock()
	clock = clock.Add(livesetMaxAge + time.Hour)
	mu.Unlock()
	s.RerankAll(context.Background())
	if got := rankEntries(s, "dead"); got != 0 {
		t.Fatalf("%d of %d entries still ranked dead after the liveset expired", got, len(dead))
	}
}

type fakeRing struct {
	mu    sync.Mutex
	order []string
	puts  map[string]int
}

func (f *fakeRing) Order(string) []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.order...)
}
func (f *fakeRing) Has(context.Context, string, []string) ([]string, error) { return nil, nil }
func (f *fakeRing) PutTo(_ context.Context, node, _ string, _ []byte, _ string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.puts[node]++
	return nil
}

// A handoff confirmed by one set of owners does not cover a later ring whose
// owners are entirely different nodes.
func TestHandoffIsRevalidatedWhenTheOwnersChange(t *testing.T) {
	s := newTestStore(t, 1<<20, 4096, nil)
	ctx := context.Background()
	var shas []string
	for i := 0; i < 5; i++ {
		body := []byte(fmt.Sprintf("live snapshot block %d", i))
		sha := storeTestSHA(body)
		if _, _, err := s.PutClass(ctx, sha, bytes.NewReader(body), chunkclass.SnapMem); err != nil {
			t.Fatal(err)
		}
		shas = append(shas, sha)
	}
	if _, err := s.ApplyLiveset(ctx, bytes.NewReader(encodeTestLiveset(time.Now().Add(time.Minute).Unix(), shas))); err != nil {
		t.Fatal(err)
	}
	ring := &fakeRing{order: []string{"x", "y", "self"}, puts: map[string]int{}}
	if res, err := s.Replicate(ctx, ring, "self"); err != nil || res.HandedOff != len(shas) {
		t.Fatalf("first handoff: %+v err=%v", res, err)
	}
	ring.mu.Lock()
	ring.order = []string{"z", "w", "self"}
	ring.mu.Unlock()
	res, err := s.Replicate(ctx, ring, "self")
	if err != nil {
		t.Fatal(err)
	}
	if res.Considered != len(shas) || ring.puts["z"] != len(shas) {
		t.Fatalf("after the owners changed: %+v, PUTs to the new owner %d, want %d", res, ring.puts["z"], len(shas))
	}
	// And an unchanged ring does not redo it.
	res, err = s.Replicate(ctx, ring, "self")
	if err != nil || res.Considered != 0 {
		t.Fatalf("an unchanged ring reconsidered %d (err=%v)", res.Considered, err)
	}
}

// A producer PUT of a chunk the liveset called dead is a fresh snapshot
// reusing it: live evidence newer than that liveset. It leaves the dead rank,
// and a liveset built before the PUT cannot put it back.
func TestProducerPutOfADeadChunkIsNoLongerDead(t *testing.T) {
	var mu sync.Mutex
	clock := time.Unix(1_800_000_000, 0)
	now := func() time.Time { mu.Lock(); defer mu.Unlock(); return clock }
	advance := func(d time.Duration) { mu.Lock(); clock = clock.Add(d); mu.Unlock() }
	s, err := NewStore(StoreConfig{Root: t.TempDir(), CapacityBytes: 1 << 20, MaxObjectBytes: 4096, HighWatermark: 0.9, LowWatermark: 0.5, Now: now}, rawVerifier)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	body := []byte("rootfs block shared by two snapshots")
	sha := storeTestSHA(body)
	if _, _, err := s.PutClass(ctx, sha, bytes.NewReader(body), chunkclass.SnapRootfs); err != nil {
		t.Fatal(err)
	}
	other := storeTestSHA([]byte("listed"))
	advance(time.Minute)
	if _, err := s.ApplyLiveset(ctx, bytes.NewReader(encodeTestLiveset(now().Unix(), []string{other}))); err != nil {
		t.Fatal(err)
	}
	if got := rankEntries(s, "dead"); got != 1 {
		t.Fatalf("dead rank holds %d before the new snapshot, want 1", got)
	}
	advance(time.Minute)
	builtBeforePut := now().Unix()
	advance(time.Minute)
	if _, _, err := s.PutClass(ctx, sha, bytes.NewReader(body), chunkclass.SnapRootfs); err != nil {
		t.Fatal(err)
	}
	if got := rankEntries(s, "dead"); got != 0 {
		t.Fatalf("a chunk a new snapshot just wrote is still ranked dead (%d)", got)
	}
	// A list the sweep built before that write does not know about it.
	if _, err := s.ApplyLiveset(ctx, bytes.NewReader(encodeTestLiveset(builtBeforePut, []string{other}))); err != nil {
		t.Fatal(err)
	}
	if got := rankEntries(s, "dead"); got != 0 {
		t.Fatalf("a liveset built before the new snapshot ranked its chunk dead again (%d)", got)
	}
}
