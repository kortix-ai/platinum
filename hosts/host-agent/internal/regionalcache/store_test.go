package regionalcache

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func rawVerifier(_ context.Context, want string, encoded []byte) error {
	sum := sha256.Sum256(encoded)
	if hex.EncodeToString(sum[:]) != want {
		return errors.New("sha mismatch")
	}
	return nil
}

func hashBody(body []byte) string {
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:])
}

func newTestStore(t *testing.T, capacity, max int64, now func() time.Time) *Store {
	t.Helper()
	s, err := NewStore(StoreConfig{
		Root:           t.TempDir(),
		CapacityBytes:  capacity,
		MaxObjectBytes: max,
		HighWatermark:  0.8,
		LowWatermark:   0.5,
		Now:            now,
	}, rawVerifier)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestStorePutOpenImmutableAndAtomic(t *testing.T) {
	s := newTestStore(t, 1024, 256, nil)
	body := []byte("encoded-wire-chunk")
	sha := hashBody(body)
	created, size, err := s.Put(context.Background(), sha, bytes.NewReader(body))
	if err != nil || !created || size != int64(len(body)) {
		t.Fatalf("first Put = created=%v size=%d err=%v", created, size, err)
	}
	created, _, err = s.Put(context.Background(), sha, bytes.NewReader(body))
	if err != nil || created {
		t.Fatalf("duplicate Put = created=%v err=%v", created, err)
	}
	f, gotSize, err := s.Open(sha)
	if err != nil {
		t.Fatal(err)
	}
	got, readErr := io.ReadAll(f)
	_ = f.Close()
	if readErr != nil || gotSize != int64(len(body)) || !bytes.Equal(got, body) {
		t.Fatalf("Open = size=%d body=%q err=%v", gotSize, got, readErr)
	}
	path, _ := s.chunkPath(sha)
	if mode := mustStat(t, path).Mode().Perm(); mode != 0o600 {
		t.Fatalf("mode = %o, want 600", mode)
	}
	matches, err := filepath.Glob(filepath.Join(filepath.Dir(path), ".tmp-*"))
	if err != nil || len(matches) != 0 {
		t.Fatalf("temporary files = %v, err=%v", matches, err)
	}
}

func TestStoreRejectsInvalidHashOversizeAndBadContent(t *testing.T) {
	s := newTestStore(t, 1024, 64, nil)
	if _, _, err := s.Put(context.Background(), "../escape", bytes.NewReader([]byte("x"))); !errors.Is(err, ErrInvalidID) {
		t.Fatalf("invalid sha error = %v", err)
	}
	large := bytes.Repeat([]byte("x"), 65)
	if _, _, err := s.Put(context.Background(), hashBody(large), bytes.NewReader(large)); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("oversize error = %v", err)
	}
	body := []byte("actual")
	if _, _, err := s.Put(context.Background(), hashBody([]byte("different")), bytes.NewReader(body)); !errors.Is(err, ErrVerify) {
		t.Fatalf("verification error = %v", err)
	}
	if got := s.Stats(); got.UsedBytes != 0 || got.Entries != 0 || got.ReservedBytes != 0 {
		t.Fatalf("stats after rejects = %+v", got)
	}
}

func TestStoreEvictsLeastRecentlyUsedToLowWatermark(t *testing.T) {
	now := time.Unix(1, 0)
	s := newTestStore(t, 100, 40, func() time.Time { return now })
	a := bytes.Repeat([]byte("a"), 30)
	b := bytes.Repeat([]byte("b"), 30)
	c := bytes.Repeat([]byte("c"), 30)
	for _, body := range [][]byte{a, b} {
		if _, _, err := s.Put(context.Background(), hashBody(body), bytes.NewReader(body)); err != nil {
			t.Fatal(err)
		}
		now = now.Add(time.Second)
	}
	// Refresh A, making B the oldest entry.
	f, _, err := s.Open(hashBody(a))
	if err != nil {
		t.Fatal(err)
	}
	_ = f.Close()
	now = now.Add(time.Second)
	if _, _, err := s.Put(context.Background(), hashBody(c), bytes.NewReader(c)); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.Open(hashBody(b)); !errors.Is(err, ErrNotFound) {
		t.Fatalf("oldest entry error = %v, want not found", err)
	}
	for _, body := range [][]byte{a, c} {
		f, _, err := s.Open(hashBody(body))
		if err != nil {
			t.Fatalf("retained entry %q: %v", body[:1], err)
		}
		_ = f.Close()
	}
	if got := s.Stats(); got.UsedBytes != 60 || got.Entries != 2 || got.Evictions != 1 {
		t.Fatalf("stats = %+v", got)
	}
}

func TestStoreConcurrentEquivalentPutsPublishOnce(t *testing.T) {
	body := bytes.Repeat([]byte("q"), 128)
	sha := hashBody(body)
	const writers = 16
	enteredVerifier := make(chan struct{})
	releaseVerifier := make(chan struct{})
	var verifyCalls atomic.Int32
	verify := func(ctx context.Context, want string, encoded []byte) error {
		if verifyCalls.Add(1) == 1 {
			close(enteredVerifier)
		}
		select {
		case <-releaseVerifier:
			return rawVerifier(ctx, want, encoded)
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	// The high watermark is exactly one object. Without per-SHA coalescing,
	// duplicate reservations would spuriously fail with ErrCapacity.
	s, err := NewStore(StoreConfig{
		Root: t.TempDir(), CapacityBytes: 160, MaxObjectBytes: 128,
		HighWatermark: .8, LowWatermark: .5,
	}, verify)
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	created := make(chan bool, writers)
	errs := make(chan error, writers)
	start := make(chan struct{})
	for i := 0; i < writers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			c, _, err := s.Put(context.Background(), sha, bytes.NewReader(body))
			created <- c
			errs <- err
		}()
	}
	close(start)
	<-enteredVerifier
	close(releaseVerifier)
	wg.Wait()
	close(created)
	close(errs)
	count := 0
	for c := range created {
		if c {
			count++
		}
	}
	for err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	if count != 1 {
		t.Fatalf("created count = %d, want 1", count)
	}
	if got := verifyCalls.Load(); got != 1 {
		t.Fatalf("verifier calls = %d, want one coalesced fill", got)
	}
	if got := s.Stats(); got.Entries != 1 || got.UsedBytes != int64(len(body)) || got.ReservedBytes != 0 {
		t.Fatalf("stats = %+v", got)
	}
}

func TestStoreRestartRemovesIncompletePublication(t *testing.T) {
	root := t.TempDir()
	shard := filepath.Join(root, "ab")
	if err := os.MkdirAll(shard, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(shard, ".tmp-crash"), []byte("partial"), 0o600); err != nil {
		t.Fatal(err)
	}
	s, err := NewStore(StoreConfig{Root: root, CapacityBytes: 1024, MaxObjectBytes: 64, HighWatermark: .8, LowWatermark: .5}, rawVerifier)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(shard, ".tmp-crash")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("incomplete publication remains: %v", err)
	}
	if !s.Ready() {
		t.Fatal("store not ready")
	}
}

func mustStat(t *testing.T, path string) os.FileInfo {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return info
}
