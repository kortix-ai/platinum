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

func TestStoreStartupFailsClosedAtObjectIndexLimit(t *testing.T) {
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
	if s != nil || !errors.Is(err, ErrStartupIndexLimit) {
		t.Fatalf("NewStore = store=%v err=%v, want startup index limit", s, err)
	}
	if len(progress) == 0 {
		t.Fatal("missing failed startup progress")
	}
	last := progress[len(progress)-1]
	if last.Phase != "failed" || last.Complete || last.Error == "" || last.EntriesIndexed != 2 {
		t.Fatalf("failed startup progress = %+v", last)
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
		s.addEntryLocked(sha, 1, old)
		s.used++
	}
	s.addEntryLocked(liveSHA, int64(len(live)), time.Unix(2, 0))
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
	if got := s.Stats(); got.UsedBytes > got.HighBytes || got.ReservedBytes != 0 || got.Entries != len(s.lru) {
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
	if stats.UsedBytes != 80 || stats.ReservedBytes != 0 || stats.Entries != 2 || stats.Evictions != 0 || len(s.lru) != 2 {
		t.Fatalf("stats after failed eviction = %+v, heap=%d", stats, len(s.lru))
	}
	for _, body := range [][]byte{a, b} {
		f, _, err := s.Open(storeTestSHA(body))
		if err != nil {
			t.Fatalf("retained body: %v", err)
		}
		_ = f.Close()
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
