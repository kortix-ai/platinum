package regionalcache

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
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

func storeTestSHA(body []byte) string {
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
	sha := storeTestSHA(body)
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
	if _, _, err := s.Put(context.Background(), storeTestSHA(large), bytes.NewReader(large)); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("oversize error = %v", err)
	}
	body := []byte("actual")
	if _, _, err := s.Put(context.Background(), storeTestSHA([]byte("different")), bytes.NewReader(body)); !errors.Is(err, ErrVerify) {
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
		if _, _, err := s.Put(context.Background(), storeTestSHA(body), bytes.NewReader(body)); err != nil {
			t.Fatal(err)
		}
		now = now.Add(time.Second)
	}
	// Refresh A, making B the oldest entry.
	f, _, err := s.Open(storeTestSHA(a))
	if err != nil {
		t.Fatal(err)
	}
	_ = f.Close()
	now = now.Add(time.Second)
	if _, _, err := s.Put(context.Background(), storeTestSHA(c), bytes.NewReader(c)); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.Open(storeTestSHA(b)); !errors.Is(err, ErrNotFound) {
		t.Fatalf("oldest entry error = %v, want not found", err)
	}
	for _, body := range [][]byte{a, c} {
		f, _, err := s.Open(storeTestSHA(body))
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
	s := newTestStore(t, 4096, 256, nil)
	body := bytes.Repeat([]byte("q"), 128)
	sha := storeTestSHA(body)
	const writers = 16
	var wg sync.WaitGroup
	created := make(chan bool, writers)
	errs := make(chan error, writers)
	for i := 0; i < writers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			c, _, err := s.Put(context.Background(), sha, bytes.NewReader(body))
			created <- c
			errs <- err
		}()
	}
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

func TestStoreCapacityBoundaryBeforeCreatingRoot(t *testing.T) {
	accepted, err := NewStore(StoreConfig{
		Root: t.TempDir(), CapacityBytes: MaxSupportedCapacityBytes,
		MaxObjectBytes: 64, HighWatermark: .8, LowWatermark: .7,
	}, rawVerifier)
	if err != nil || !accepted.Ready() {
		t.Fatalf("maximum supported capacity was rejected: store=%v err=%v", accepted, err)
	}

	root := filepath.Join(t.TempDir(), "must-not-be-created")
	_, err = NewStore(StoreConfig{
		Root: root, CapacityBytes: MaxSupportedCapacityBytes + 1,
		MaxObjectBytes: 64, HighWatermark: .8, LowWatermark: .7,
	}, rawVerifier)
	if !errors.Is(err, ErrStartupCapacity) {
		t.Fatalf("NewStore error = %v, want startup capacity", err)
	}
	if _, statErr := os.Stat(root); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("unsupported store created root: %v", statErr)
	}
}

func TestStoreIndexLimitMustFitExplicitMemoryEnvelope(t *testing.T) {
	root := filepath.Join(t.TempDir(), "must-not-be-created")
	_, err := NewStore(StoreConfig{
		Root: root, CapacityBytes: 1024, MaxObjectBytes: 64,
		HighWatermark: .8, LowWatermark: .7,
		MaxIndexMemoryBytes: DefaultIndexMemoryBytes,
		MaxIndexEntries:     MaxEntriesForIndexMemory(DefaultIndexMemoryBytes) + 1,
	}, rawVerifier)
	if err == nil || !strings.Contains(err.Error(), "memory-derived limit") {
		t.Fatalf("unsafe index memory configuration error = %v", err)
	}
	if _, statErr := os.Stat(root); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("unsafe index configuration created root: %v", statErr)
	}

	accepted, err := NewStore(StoreConfig{
		Root: t.TempDir(), CapacityBytes: 1024, MaxObjectBytes: 64,
		HighWatermark: .8, LowWatermark: .7,
		MaxIndexMemoryBytes: MaxSupportedIndexMemoryBytes,
		MaxIndexEntries:     FileStoreV1MaxIndexEntries,
	}, rawVerifier)
	if err != nil {
		t.Fatalf("fully funded hard index ceiling was rejected: %v", err)
	}
	if stats := accepted.Stats(); stats.MaxIndexEntries != FileStoreV1MaxIndexEntries || stats.MaxIndexMemoryBytes != MaxSupportedIndexMemoryBytes {
		t.Fatalf("accepted index limits = %+v", stats)
	}
}

func TestStoreStartupReportsProgressAndOnlyCompletesWhenReady(t *testing.T) {
	root := t.TempDir()
	for _, body := range [][]byte{[]byte("one"), []byte("two"), []byte("three")} {
		sha := storeTestSHA(body)
		path := filepath.Join(root, sha[:2], sha)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, body, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	var progress []StartupProgress
	s, err := NewStore(StoreConfig{
		Root: root, CapacityBytes: 1024, MaxObjectBytes: 64,
		HighWatermark: .8, LowWatermark: .7, MaxIndexEntries: 3,
		ScanProgressEvery: 1,
		OnStartupProgress: func(p StartupProgress) { progress = append(progress, p) },
	}, rawVerifier)
	if err != nil {
		t.Fatal(err)
	}
	if !s.Ready() {
		t.Fatal("store not ready after successful scan")
	}
	if len(progress) < 2 {
		t.Fatalf("startup progress events = %d", len(progress))
	}
	last := progress[len(progress)-1]
	if last.Phase != "ready" || !last.Complete || last.Error != "" || last.FilesSeen != 3 || last.EntriesIndexed != 3 || last.BytesIndexed != 11 {
		t.Fatalf("final startup progress = %+v", last)
	}
	for _, event := range progress[:len(progress)-1] {
		if event.Complete {
			t.Fatalf("premature ready progress = %+v", event)
		}
	}
}

func TestStoreStartupDiscardsDisposableOverflowAtObjectIndexLimit(t *testing.T) {
	root := t.TempDir()
	for _, body := range [][]byte{[]byte("one"), []byte("two"), []byte("three")} {
		sha := storeTestSHA(body)
		path := filepath.Join(root, sha[:2], sha)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, body, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	var progress []StartupProgress
	s, err := NewStore(StoreConfig{
		Root: root, CapacityBytes: 1024, MaxObjectBytes: 64,
		HighWatermark: .8, LowWatermark: .7, MaxIndexEntries: 2,
		ScanProgressEvery: 1,
		OnStartupProgress: func(p StartupProgress) { progress = append(progress, p) },
	}, rawVerifier)
	if err != nil || s == nil || !s.Ready() {
		t.Fatalf("NewStore = store=%v err=%v, want ready store after overflow cleanup", s, err)
	}
	if len(progress) == 0 {
		t.Fatal("missing failed startup progress")
	}
	last := progress[len(progress)-1]
	if last.Phase != "ready" || !last.Complete || last.Error != "" || last.EntriesIndexed != 2 || last.EntriesEvicted != 1 {
		t.Fatalf("overflow-cleanup startup progress = %+v", last)
	}
	if stats := s.Stats(); stats.Entries != 2 || stats.Evictions != 1 {
		t.Fatalf("stats after startup overflow cleanup = %+v", stats)
	}
}

func TestStoreStartupScanCanBeCancelled(t *testing.T) {
	root := t.TempDir()
	for i := 0; i < 100; i++ {
		body := []byte(fmt.Sprintf("object-%d", i))
		sha := storeTestSHA(body)
		path := filepath.Join(root, sha[:2], sha)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, body, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	var once sync.Once
	_, err := NewStore(StoreConfig{
		Context: ctx, Root: root, CapacityBytes: 1024, MaxObjectBytes: 64,
		HighWatermark: .8, LowWatermark: .7, ScanProgressEvery: 1,
		OnStartupProgress: func(p StartupProgress) {
			if p.FilesSeen >= 5 {
				once.Do(cancel)
			}
		},
	}, rawVerifier)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled startup error = %v", err)
	}
}

func TestStoreRuntimeObjectLimitEvictsBeforeIndexingAnotherObject(t *testing.T) {
	s, err := NewStore(StoreConfig{
		Root: t.TempDir(), CapacityBytes: 1024, MaxObjectBytes: 64,
		HighWatermark: .8, LowWatermark: .7, MaxIndexEntries: 2,
	}, rawVerifier)
	if err != nil {
		t.Fatal(err)
	}
	for _, body := range [][]byte{[]byte("one"), []byte("two"), []byte("three")} {
		if _, _, err := s.Put(context.Background(), storeTestSHA(body), bytes.NewReader(body)); err != nil {
			t.Fatal(err)
		}
	}
	stats := s.Stats()
	if stats.Entries != 2 || stats.MaxIndexEntries != 2 || stats.ReservedEntries != 0 || stats.Evictions != 1 {
		t.Fatalf("stats after object-limit eviction = %+v", stats)
	}
}

func TestStoreVerifiedPutRepairsSameSizeCorruptIndexedObject(t *testing.T) {
	root := t.TempDir()
	want := []byte("valid-wire-bytes")
	sha := storeTestSHA(want)
	path := filepath.Join(root, sha[:2], sha)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	bad := append([]byte(nil), want...)
	bad[0] ^= 0xff
	if err := os.WriteFile(path, bad, 0o600); err != nil {
		t.Fatal(err)
	}

	s, err := NewStore(StoreConfig{Root: root, CapacityBytes: 1024, MaxObjectBytes: 64, HighWatermark: .8, LowWatermark: .5}, rawVerifier)
	if err != nil {
		t.Fatal(err)
	}
	if got := s.Stats(); got.Entries != 1 || got.UsedBytes != int64(len(bad)) {
		t.Fatalf("restart index = %+v", got)
	}
	created, size, err := s.Put(context.Background(), sha, bytes.NewReader(want))
	if err != nil || !created || size != int64(len(want)) {
		t.Fatalf("repair Put = created=%v size=%d err=%v", created, size, err)
	}
	f, gotSize, err := s.Open(sha)
	if err != nil {
		t.Fatal(err)
	}
	got, readErr := io.ReadAll(f)
	_ = f.Close()
	if readErr != nil || gotSize != int64(len(want)) || !bytes.Equal(got, want) {
		t.Fatalf("repaired Open = size=%d body=%x err=%v", gotSize, got, readErr)
	}
	if got := s.Stats(); got.Entries != 1 || got.UsedBytes != int64(len(want)) || got.ReservedBytes != 0 {
		t.Fatalf("stats after repair = %+v", got)
	}
}

func TestStoreConcurrentOpenSeesWholeOldOrRepairedObject(t *testing.T) {
	root := t.TempDir()
	want := bytes.Repeat([]byte("v"), 128)
	sha := storeTestSHA(want)
	path := filepath.Join(root, sha[:2], sha)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	bad := bytes.Repeat([]byte("x"), len(want))
	if err := os.WriteFile(path, bad, 0o600); err != nil {
		t.Fatal(err)
	}
	s, err := NewStore(StoreConfig{Root: root, CapacityBytes: 4096, MaxObjectBytes: 256, HighWatermark: .8, LowWatermark: .5}, rawVerifier)
	if err != nil {
		t.Fatal(err)
	}

	start := make(chan struct{})
	var wg sync.WaitGroup
	errCh := make(chan error, 65)
	for i := 0; i < 64; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			for j := 0; j < 50; j++ {
				f, size, err := s.Open(sha)
				if err != nil {
					errCh <- err
					return
				}
				got, err := io.ReadAll(f)
				_ = f.Close()
				if err != nil {
					errCh <- err
					return
				}
				if size != int64(len(got)) || (!bytes.Equal(got, bad) && !bytes.Equal(got, want)) {
					errCh <- errors.New("reader observed partial or mismatched publication")
					return
				}
			}
		}()
	}
	close(start)
	if created, _, err := s.Put(context.Background(), sha, bytes.NewReader(want)); err != nil || !created {
		t.Fatalf("repair Put = created=%v err=%v", created, err)
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}
}

func TestStoreRepairIsPinnedAgainstConcurrentEviction(t *testing.T) {
	root := t.TempDir()
	want := bytes.Repeat([]byte("r"), 40)
	sha := storeTestSHA(want)
	path := filepath.Join(root, sha[:2], sha)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	bad := bytes.Repeat([]byte("b"), len(want))
	if err := os.WriteFile(path, bad, 0o600); err != nil {
		t.Fatal(err)
	}
	enteredRepairVerify := make(chan struct{})
	releaseRepairVerify := make(chan struct{})
	var calls atomic.Int32
	verify := func(ctx context.Context, gotSHA string, encoded []byte) error {
		if gotSHA == sha && bytes.Equal(encoded, want) && calls.Add(1) == 1 {
			close(enteredRepairVerify)
			select {
			case <-releaseRepairVerify:
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		return rawVerifier(ctx, gotSHA, encoded)
	}
	s, err := NewStore(StoreConfig{Root: root, CapacityBytes: 100, MaxObjectBytes: 40, HighWatermark: .8, LowWatermark: .5}, verify)
	if err != nil {
		t.Fatal(err)
	}
	old := bytes.Repeat([]byte("e"), 20)
	oldSHA := storeTestSHA(old)
	if _, _, err := s.Put(context.Background(), oldSHA, bytes.NewReader(old)); err != nil {
		t.Fatal(err)
	}

	repairErr := make(chan error, 1)
	go func() {
		_, _, err := s.Put(context.Background(), sha, bytes.NewReader(want))
		repairErr <- err
	}()
	<-enteredRepairVerify
	other := bytes.Repeat([]byte("o"), 40)
	if _, _, err := s.Put(context.Background(), storeTestSHA(other), bytes.NewReader(other)); err != nil {
		t.Fatalf("concurrent fill: %v", err)
	}
	close(releaseRepairVerify)
	if err := <-repairErr; err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.Open(oldSHA); !errors.Is(err, ErrNotFound) {
		t.Fatalf("old eviction candidate error = %v, want not found", err)
	}
	f, _, err := s.Open(sha)
	if err != nil {
		t.Fatal(err)
	}
	got, _ := io.ReadAll(f)
	_ = f.Close()
	if !bytes.Equal(got, want) {
		t.Fatalf("repair body = %x", got)
	}
	if got := s.Stats(); got.UsedBytes > got.HighBytes || got.ReservedBytes != 0 || got.Evictions != 1 {
		t.Fatalf("stats after repair/eviction race = %+v", got)
	}
}

func TestStoreLargeIndexEvictionKeepsReadsResponsive(t *testing.T) {
	root := t.TempDir()
	const entries = 100_000
	s, err := NewStore(StoreConfig{
		Root: root, CapacityBytes: 125_000, MaxObjectBytes: 64,
		HighWatermark: .8, LowWatermark: .5,
	}, rawVerifier)
	if err != nil {
		t.Fatal(err)
	}

	// Keep one real, recently used object in the large synthetic index so Open
	// exercises the same heap while the background worker is blocked in unlink.
	live := []byte("live-cache-entry")
	liveSHA := storeTestSHA(live)
	livePath, _ := s.chunkPath(liveSHA)
	if err := os.MkdirAll(filepath.Dir(livePath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(livePath, live, 0o600); err != nil {
		t.Fatal(err)
	}
	old := time.Unix(1, 0)
	s.mu.Lock()
	for i := 0; i < entries-len(live)-10; i++ {
		sha := fmt.Sprintf("%064x", i+1)
		s.addEntryLocked(sha, 1, old, 0)
		s.used++
	}
	s.addEntryLocked(liveSHA, int64(len(live)), time.Unix(2, 0), 0)
	s.used += int64(len(live))
	s.mu.Unlock()

	removeEntered := make(chan struct{})
	releaseRemove := make(chan struct{})
	var first sync.Once
	s.remove = func(string) error {
		first.Do(func() {
			close(removeEntered)
			<-releaseRemove
		})
		return nil
	}
	fill := []byte("forces-background-eviction")
	putDone := make(chan error, 1)
	go func() {
		_, _, err := s.Put(context.Background(), storeTestSHA(fill), bytes.NewReader(fill))
		putDone <- err
	}()
	<-removeEntered

	readDone := make(chan error, 1)
	go func() {
		f, size, err := s.Open(liveSHA)
		if err != nil {
			readDone <- err
			return
		}
		got, err := io.ReadAll(f)
		_ = f.Close()
		if err == nil && (size != int64(len(live)) || !bytes.Equal(got, live)) {
			err = errors.New("live object changed during background eviction")
		}
		readDone <- err
	}()
	select {
	case err := <-readDone:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("Open blocked behind eviction disk I/O")
	}
	duplicateDone := make(chan error, 1)
	go func() {
		created, _, err := s.Put(context.Background(), liveSHA, bytes.NewReader(live))
		if err == nil && created {
			err = errors.New("valid duplicate was republished")
		}
		duplicateDone <- err
	}()
	select {
	case err := <-duplicateDone:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("unrelated duplicate Put blocked behind eviction disk I/O")
	}

	close(releaseRemove)
	if err := <-putDone; err != nil {
		t.Fatal(err)
	}
	if got := s.Stats(); got.UsedBytes > got.HighBytes || got.ReservedBytes != 0 || got.Entries != s.heapLen() {
		t.Fatalf("large-index stats after eviction = %+v", got)
	}
}

func TestStoreEvictionFailurePreservesExactAccounting(t *testing.T) {
	s := newTestStore(t, 100, 40, nil)
	a := bytes.Repeat([]byte("a"), 40)
	b := bytes.Repeat([]byte("b"), 40)
	for _, body := range [][]byte{a, b} {
		if _, _, err := s.Put(context.Background(), storeTestSHA(body), bytes.NewReader(body)); err != nil {
			t.Fatal(err)
		}
	}
	s.remove = func(string) error { return errors.New("injected unlink failure") }
	c := bytes.Repeat([]byte("c"), 40)
	if _, _, err := s.Put(context.Background(), storeTestSHA(c), bytes.NewReader(c)); !errors.Is(err, ErrCapacity) {
		t.Fatalf("Put with failed eviction error = %v, want capacity", err)
	}
	stats := s.Stats()
	if stats.UsedBytes != 80 || stats.ReservedBytes != 0 || stats.Entries != 2 || stats.Evictions != 0 || s.heapLen() != 2 {
		t.Fatalf("stats after failed eviction = %+v, heap=%d", stats, s.heapLen())
	}
	for _, body := range [][]byte{a, b} {
		f, _, err := s.Open(storeTestSHA(body))
		if err != nil {
			t.Fatalf("retained body: %v", err)
		}
		_ = f.Close()
	}
}

func TestStorePutCancellationDoesNotWaitForBlockedEvictionIO(t *testing.T) {
	s := newTestStore(t, 100, 40, nil)
	for _, body := range [][]byte{bytes.Repeat([]byte("a"), 40), bytes.Repeat([]byte("b"), 40)} {
		if _, _, err := s.Put(context.Background(), storeTestSHA(body), bytes.NewReader(body)); err != nil {
			t.Fatal(err)
		}
	}
	removeEntered := make(chan struct{})
	releaseRemove := make(chan struct{})
	var once sync.Once
	realRemove := s.remove
	s.remove = func(path string) error {
		once.Do(func() { close(removeEntered) })
		<-releaseRemove
		return realRemove(path)
	}
	ctx, cancel := context.WithCancel(context.Background())
	putDone := make(chan error, 1)
	body := bytes.Repeat([]byte("c"), 40)
	go func() {
		_, _, err := s.Put(ctx, storeTestSHA(body), bytes.NewReader(body))
		putDone <- err
	}()
	<-removeEntered
	cancel()
	select {
	case err := <-putDone:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("cancelled Put error = %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("cancelled Put waited for blocked unlink")
	}
	close(releaseRemove)
	deadline := time.Now().Add(time.Second)
	for {
		s.mu.Lock()
		running := s.eviction != nil
		s.mu.Unlock()
		if !running {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("eviction worker did not finish after unlink release")
		}
		time.Sleep(time.Millisecond)
	}
}

func TestStoreRepairReservesTemporaryDiskAndPublishesOutsideGlobalMutex(t *testing.T) {
	s := newTestStore(t, 1024, 64, nil)
	body := []byte("repair-me")
	sha := storeTestSHA(body)
	if _, _, err := s.Put(context.Background(), sha, bytes.NewReader(body)); err != nil {
		t.Fatal(err)
	}
	path, _ := s.chunkPath(sha)
	if err := os.WriteFile(path, []byte("corrupt!!"), 0o600); err != nil {
		t.Fatal(err)
	}

	renameEntered := make(chan struct{})
	releaseRename := make(chan struct{})
	realRename := s.rename
	s.rename = func(oldPath, newPath string) error {
		close(renameEntered)
		<-releaseRename
		return realRename(oldPath, newPath)
	}
	putDone := make(chan error, 1)
	go func() {
		_, _, err := s.Put(context.Background(), sha, bytes.NewReader(body))
		putDone <- err
	}()
	<-renameEntered

	statsDone := make(chan StoreStats, 1)
	go func() { statsDone <- s.Stats() }()
	select {
	case stats := <-statsDone:
		if stats.ReservedBytes != 0 || stats.PhysicalReservedBytes != int64(len(body)) {
			t.Fatalf("reservations while repair publication is blocked = %+v", stats)
		}
	case <-time.After(time.Second):
		t.Fatal("Stats blocked behind rename")
	}

	close(releaseRename)
	if err := <-putDone; err != nil {
		t.Fatal(err)
	}
	if stats := s.Stats(); stats.ReservedBytes != 0 || stats.PhysicalReservedBytes != 0 || stats.ReservedEntries != 0 {
		t.Fatalf("reservations after repair = %+v", stats)
	}
}

func TestStoreEvictsWhenExternalFilesystemPressureLeavesTooLittleTemporarySpace(t *testing.T) {
	var available atomic.Int64
	available.Store(1_000)
	s, err := NewStore(StoreConfig{
		Root: t.TempDir(), CapacityBytes: 200, MaxObjectBytes: 40,
		HighWatermark: .8, LowWatermark: .5,
		DiskAvailableBytes: func(string) (int64, error) { return available.Load(), nil },
		// The free-space floor is a fraction of the filesystem SIZE, so a test
		// that fixes available bytes has to fix the size beside it: 2% of 1000
		// is 20 bytes of headroom this store will not take.
		DiskTotalBytes: func(string) (int64, error) { return 1_000, nil },
	}, rawVerifier)
	if err != nil {
		t.Fatal(err)
	}
	for _, body := range [][]byte{bytes.Repeat([]byte("a"), 40), bytes.Repeat([]byte("b"), 40)} {
		if _, _, err := s.Put(context.Background(), storeTestSHA(body), bytes.NewReader(body)); err != nil {
			t.Fatal(err)
		}
	}
	available.Store(20)
	realRemove := s.remove
	s.remove = func(path string) error {
		if err := realRemove(path); err != nil {
			return err
		}
		available.Add(40)
		return nil
	}
	c := bytes.Repeat([]byte("c"), 40)
	if created, _, err := s.Put(context.Background(), storeTestSHA(c), bytes.NewReader(c)); err != nil || !created {
		t.Fatalf("Put under external disk pressure = created=%v err=%v", created, err)
	}
	if stats := s.Stats(); stats.UsedBytes != 80 || stats.Evictions != 1 || stats.PhysicalReservedBytes != 0 {
		t.Fatalf("stats after disk-pressure eviction = %+v", stats)
	}
}

func TestStoreDiskPressureFailureReleasesEveryReservation(t *testing.T) {
	s, err := NewStore(StoreConfig{
		Root: t.TempDir(), CapacityBytes: 100, MaxObjectBytes: 40,
		HighWatermark: .8, LowWatermark: .5,
		DiskAvailableBytes: func(string) (int64, error) { return 0, nil },
		DiskTotalBytes:     func(string) (int64, error) { return 1_000, nil },
	}, rawVerifier)
	if err != nil {
		t.Fatal(err)
	}
	body := bytes.Repeat([]byte("x"), 40)
	if _, _, err := s.Put(context.Background(), storeTestSHA(body), bytes.NewReader(body)); !errors.Is(err, ErrCapacity) {
		t.Fatalf("Put error = %v, want capacity", err)
	}
	if stats := s.Stats(); stats.UsedBytes != 0 || stats.ReservedBytes != 0 || stats.PhysicalReservedBytes != 0 || stats.ReservedEntries != 0 || stats.Entries != 0 {
		t.Fatalf("stats after disk-pressure rejection = %+v", stats)
	}
}

func TestStoreDiskIOFailureDegradesReadinessUntilHystereticRecovery(t *testing.T) {
	s := newTestStore(t, 1024, 64, nil)
	realRename := s.rename
	s.rename = func(string, string) error { return syscall.ENOSPC }
	body := []byte("disk-failure")
	if _, _, err := s.Put(context.Background(), storeTestSHA(body), bytes.NewReader(body)); err == nil {
		t.Fatal("ENOSPC publication unexpectedly succeeded")
	}
	if s.Ready() {
		t.Fatal("store stayed ready after ENOSPC")
	}
	if stats := s.Stats(); stats.DiskHealthy || stats.LastDiskError == "" || stats.PhysicalReservedBytes != 0 || stats.ReservedBytes != 0 {
		t.Fatalf("stats after ENOSPC = %+v", stats)
	}

	s.rename = realRename
	for i := 0; i < 2; i++ {
		body := []byte(fmt.Sprintf("recovery-%d", i))
		if _, _, err := s.Put(context.Background(), storeTestSHA(body), bytes.NewReader(body)); err != nil {
			t.Fatal(err)
		}
		if s.Ready() {
			t.Fatalf("store recovered before hysteresis operation %d", i+1)
		}
	}
	body = []byte("recovery-2")
	if _, _, err := s.Put(context.Background(), storeTestSHA(body), bytes.NewReader(body)); err != nil {
		t.Fatal(err)
	}
	if !s.Ready() || !s.Stats().DiskHealthy {
		t.Fatal("store did not recover after three successful publications")
	}
}

// A node depooled for an unhealthy disk gets no PUTs, so the disk must be
// able to recover without them: probes count toward the same hysteresis,
// a failed probe resets it, and a disk that keeps failing stays unhealthy.
func TestStoreUnhealthyDiskRecoversByProbeWithoutTraffic(t *testing.T) {
	s := newTestStore(t, 1024, 64, nil)
	realAvailable := s.diskAvailable
	s.diskAvailable = func(string) (int64, error) { return 0, syscall.EIO }
	if s.Stats().DiskHealthy || s.Ready() {
		t.Fatal("an EIO statfs left the disk healthy")
	}
	if s.ProbeDisk() || s.Ready() {
		t.Fatal("a probe of a disk still failing statfs reported healthy")
	}
	s.diskAvailable = realAvailable
	for i := 0; i < 2; i++ {
		if s.ProbeDisk() || s.Ready() {
			t.Fatalf("recovered before the hysteresis, at probe %d", i+1)
		}
	}
	s.diskAvailable = func(string) (int64, error) { return 0, syscall.ENOSPC }
	if s.ProbeDisk() {
		t.Fatal("a failed probe counted toward recovery")
	}
	s.diskAvailable = realAvailable
	for i := 0; i < 2; i++ {
		if s.ProbeDisk() {
			t.Fatalf("a failed probe did not reset the hysteresis (healthy at probe %d)", i+1)
		}
	}
	if !s.ProbeDisk() || !s.Ready() || !s.Stats().DiskHealthy {
		t.Fatal("three good probes in a row did not bring the disk back")
	}
	if ents, _ := os.ReadDir(s.root); len(ents) > 0 {
		for _, e := range ents {
			if strings.HasPrefix(e.Name(), ".tmp-probe-") {
				t.Fatalf("a probe left %s behind", e.Name())
			}
		}
	}
}

func TestStoreInvalidExternalSnapshotIsReconciledBeforeLRUTouch(t *testing.T) {
	s := newTestStore(t, 100, 40, nil)
	a := bytes.Repeat([]byte("a"), 40)
	b := bytes.Repeat([]byte("b"), 40)
	for _, body := range [][]byte{a, b} {
		if _, _, err := s.Put(context.Background(), storeTestSHA(body), bytes.NewReader(body)); err != nil {
			t.Fatal(err)
		}
	}
	aSHA := storeTestSHA(a)
	aPath, _ := s.chunkPath(aSHA)
	if err := os.Truncate(aPath, 0); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 10; i++ {
		if f, _, err := s.Open(aSHA); !errors.Is(err, ErrNotFound) {
			if f != nil {
				_ = f.Close()
			}
			t.Fatalf("Open truncated object %d error = %v, want not found", i, err)
		}
	}
	if stats := s.Stats(); stats.UsedBytes != 40 || stats.Entries != 1 {
		t.Fatalf("stats after invalid snapshot reconciliation = %+v", stats)
	}
	c := bytes.Repeat([]byte("c"), 40)
	if _, _, err := s.Put(context.Background(), storeTestSHA(c), bytes.NewReader(c)); err != nil {
		t.Fatal(err)
	}
	bFile, _, err := s.Open(storeTestSHA(b))
	if err != nil {
		t.Fatalf("valid peer was evicted after ghost reconciliation: %v", err)
	}
	_ = bFile.Close()
	if stats := s.Stats(); stats.UsedBytes != 80 || stats.Entries != 2 || stats.Evictions != 0 {
		t.Fatalf("final stats after ghost reconciliation = %+v", stats)
	}
}

func TestStoreBoundedReconcilerRepairsBulkExternalDeletion(t *testing.T) {
	s := newTestStore(t, 1024, 64, nil)
	bodies := [][]byte{[]byte("one"), []byte("two"), []byte("three")}
	for _, body := range bodies {
		if _, _, err := s.Put(context.Background(), storeTestSHA(body), bytes.NewReader(body)); err != nil {
			t.Fatal(err)
		}
	}
	for _, body := range bodies[:2] {
		path, _ := s.chunkPath(storeTestSHA(body))
		if err := os.Remove(path); err != nil {
			t.Fatal(err)
		}
	}
	reconciled, err := s.ReconcileSome(context.Background(), 10)
	if err != nil {
		t.Fatal(err)
	}
	if reconciled != 2 {
		t.Fatalf("reconciled=%d, want 2", reconciled)
	}
	if stats := s.Stats(); stats.Entries != 1 || stats.UsedBytes != int64(len(bodies[2])) {
		t.Fatalf("stats after bounded reconciliation = %+v", stats)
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

// A raise is pure headroom: the watermarks move, the heap does not. Anything
// that evicted here would mean a capacity increase costs the node a
// multi-hundred-gigabyte refill over the network to learn it has more room.
func TestSetCapacityRaiseRecomputesWatermarksWithoutEviction(t *testing.T) {
	s := newTestStore(t, 1000, 500, nil)
	resident := bytes.Repeat([]byte("a"), 300)
	if _, _, err := s.Put(context.Background(), storeTestSHA(resident), bytes.NewReader(resident)); err != nil {
		t.Fatal(err)
	}

	// One publication parked mid-rename holds a real byte reservation, which
	// is the only way a purely logical over-commit is reachable: eviction can
	// always free indexed bytes, but it can never free bytes reserved by an
	// in-flight PUT.
	blocked := bytes.Repeat([]byte("b"), 450)
	blockedSHA := storeTestSHA(blocked)
	renameEntered := make(chan struct{})
	releaseRename := make(chan struct{})
	var once sync.Once
	realRename := s.rename
	s.rename = func(from, to string) error {
		if filepath.Base(to) == blockedSHA {
			once.Do(func() { close(renameEntered) })
			<-releaseRename
		}
		return realRename(from, to)
	}
	blockedDone := make(chan error, 1)
	go func() {
		_, _, err := s.Put(context.Background(), blockedSHA, bytes.NewReader(blocked))
		blockedDone <- err
	}()
	<-renameEntered

	incoming := bytes.Repeat([]byte("c"), 400)
	incomingSHA := storeTestSHA(incoming)
	if _, _, err := s.Put(context.Background(), incomingSHA, bytes.NewReader(incoming)); !errors.Is(err, ErrCapacity) {
		t.Fatalf("Put beyond the 800-byte high watermark = %v, want capacity", err)
	}
	if stats := s.Stats(); stats.Evictions != 0 || stats.Entries != 1 || stats.UsedBytes != 300 {
		t.Fatalf("refused Put disturbed the index: %+v", stats)
	}

	if err := s.SetCapacityBytes(4000); err != nil {
		t.Fatal(err)
	}
	stats := s.Stats()
	if stats.CapacityBytes != 4000 || stats.HighBytes != 3200 || stats.LowBytes != 2000 {
		t.Fatalf("watermarks after raise = %+v", stats)
	}
	if stats.Evictions != 0 || stats.Entries != 1 || stats.UsedBytes != 300 {
		t.Fatalf("raise evicted or reindexed: %+v", stats)
	}

	// The LRU picks the new watermark up on the very next reservation: no
	// restart, no re-scan, no re-registration.
	if created, _, err := s.Put(context.Background(), incomingSHA, bytes.NewReader(incoming)); err != nil || !created {
		t.Fatalf("Put after raise = created=%v err=%v", created, err)
	}
	close(releaseRename)
	if err := <-blockedDone; err != nil {
		t.Fatalf("parked publication = %v", err)
	}
	if stats := s.Stats(); stats.Evictions != 0 || stats.Entries != 3 || stats.UsedBytes != 1150 {
		t.Fatalf("stats after raise = %+v, want 3 entries / 1150 bytes / 0 evictions", stats)
	}
}

func TestSetCapacityRejectsInvalid(t *testing.T) {
	s := newTestStore(t, 1000, 500, nil)
	if err := s.SetCapacityBytes(0); err == nil {
		t.Fatal("zero capacity accepted")
	}
	if err := s.SetCapacityBytes(-1); err == nil {
		t.Fatal("negative capacity accepted")
	}
	if err := s.SetCapacityBytes(MaxSupportedCapacityBytes + 1); !errors.Is(err, ErrStartupCapacity) {
		t.Fatalf("capacity above the node limit = %v, want startup capacity", err)
	}
	// 600 * 0.8 = 480, which cannot hold one 500-byte object: the same
	// invariant NewStore refuses to start with.
	if err := s.SetCapacityBytes(600); err == nil || !strings.Contains(err.Error(), "high watermark") {
		t.Fatalf("high watermark below one maximum object = %v", err)
	}
	if stats := s.Stats(); stats.CapacityBytes != 1000 || stats.HighBytes != 800 || stats.LowBytes != 500 {
		t.Fatalf("rejected change mutated the store: %+v", stats)
	}
}

// The last line of defence, and the only one that does not depend on any claim
// about the filesystem being correct. Three designs tried to prove a cache was
// pointed at storage it owned; this one assumes the proof failed and keeps the
// damage to a degraded cache instead of a full filesystem.
func TestStoreLeavesAFreeSpaceFloorOnEveryFilesystem(t *testing.T) {
	// 2% of a 100 GiB filesystem is 2 GiB — below the 8 GiB absolute floor, so
	// 8 GiB is what applies.
	const total = 100 << 30
	var available atomic.Int64
	available.Store(9 << 30)
	s, err := NewStore(StoreConfig{
		Root: t.TempDir(), CapacityBytes: 1 << 30, MaxObjectBytes: 1 << 20,
		HighWatermark: .8, LowWatermark: .5,
		DiskAvailableBytes: func(string) (int64, error) { return available.Load(), nil },
		DiskTotalBytes:     func(string) (int64, error) { return total, nil },
	}, rawVerifier)
	if err != nil {
		t.Fatal(err)
	}
	if got := s.minFreeBytesLocked(); got != MinFreeAbsoluteBytes {
		t.Fatalf("min free on a 100 GiB filesystem = %d, want the %d absolute floor", got, MinFreeAbsoluteBytes)
	}

	// A gigabyte of headroom above the floor: the write is accepted, and the
	// cache's logical budget is nowhere near full.
	body := bytes.Repeat([]byte("a"), 1<<20)
	if _, _, err := s.Put(context.Background(), storeTestSHA(body), bytes.NewReader(body)); err != nil {
		t.Fatalf("Put with a gigabyte above the floor = %v", err)
	}

	// Something else on the filesystem eats into the floor. The cache evicts
	// its own entries toward it first — that is what it is for — and then
	// refuses rather than taking the last of the filesystem.
	available.Store(8 << 30)
	next := bytes.Repeat([]byte("b"), 1<<20)
	_, _, err = s.Put(context.Background(), storeTestSHA(next), bytes.NewReader(next))
	if !errors.Is(err, ErrCapacity) {
		t.Fatalf("Put at the free-space floor = %v, want capacity", err)
	}
	if !strings.Contains(err.Error(), "min_free") {
		t.Fatalf("the refusal does not name the floor: %v", err)
	}
	if stats := s.Stats(); stats.Evictions == 0 {
		t.Fatalf("the store refused without first evicting its own entries: %+v", stats)
	}
	// A refused write leaves nothing reserved behind it.
	if stats := s.Stats(); stats.ReservedBytes != 0 || stats.PhysicalReservedBytes != 0 || stats.ReservedEntries != 0 {
		t.Fatalf("reservations after a floor refusal = %+v", stats)
	}

	// 2% is what applies once the filesystem is big enough for it to be the
	// larger of the two…
	s.diskTotal = func(string) (int64, error) { return 1 << 40, nil }
	if got, want := s.minFreeBytesLocked(), int64(1<<40)/MinFreeFilesystemDivisor; got != want {
		t.Fatalf("min free on a 1 TiB filesystem = %d, want %d", got, want)
	}
	// …and a filesystem too small to spare 8 GiB gets the fraction instead, so
	// a small store is degraded rather than unusable.
	s.diskTotal = func(string) (int64, error) { return 4 << 30, nil }
	if got, want := s.minFreeBytesLocked(), int64(4<<30)/MinFreeFilesystemDivisor; got != want {
		t.Fatalf("min free on a 4 GiB filesystem = %d, want %d", got, want)
	}
	// A filesystem this store cannot measure is not one it should fill.
	s.diskTotal = func(string) (int64, error) { return 0, errors.New("statfs refused") }
	if got := s.minFreeBytesLocked(); got != MinFreeAbsoluteBytes {
		t.Fatalf("min free with an unmeasurable filesystem = %d, want the absolute floor", got)
	}
}
