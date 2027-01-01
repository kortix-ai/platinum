package metad

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// After a failed chunk-dir fsync the retry must not report success: the
// renamed file exists, but the entry may not be on disk.
func TestChunkDirSyncFailureSticky(t *testing.T) {
	cs, err := NewChunkStore(t.TempDir(), true, "")
	if err != nil {
		t.Fatal(err)
	}
	fail := errors.New("EIO")
	calls := 0
	cs.syncDir = func(d *os.File) error {
		calls++
		if calls == 1 {
			return fail
		}
		return d.Sync()
	}
	put := func(b []byte) (string, error) {
		h := sha256.Sum256(b)
		sha := hex.EncodeToString(h[:])
		return sha, cs.putLocal(sha, b)
	}
	a := []byte("chunk a")
	sha, err := put(a)
	if !errors.Is(err, fail) {
		t.Fatalf("first put: %v, want the dir fsync failure", err)
	}
	if _, err := put(a); !errors.Is(err, fail) {
		t.Fatalf("retry of the same chunk: %v, want the failure (not success)", err)
	}
	// another chunk in the same dir: its dir fsync cannot be trusted either
	dir := filepath.Dir(cs.path(sha))
	for i := 0; i < 5000; i++ {
		b := []byte{byte(i), byte(i >> 8), 'x'}
		h := sha256.Sum256(b)
		s2 := hex.EncodeToString(h[:])
		if filepath.Dir(cs.path(s2)) != dir {
			continue
		}
		if err := cs.putLocal(s2, b); !errors.Is(err, fail) {
			t.Fatalf("put into the failed dir: %v, want the failure", err)
		}
		return
	}
	t.Fatal("no second chunk in the same dir found")
}

// A chunk dir that cannot be opened for its fsync fails the put, and the
// retry stores the chunk again instead of finding the file and acking it.
func TestChunkDirOpenFailureFailsPut(t *testing.T) {
	cs, err := NewChunkStore(t.TempDir(), true, "")
	if err != nil {
		t.Fatal(err)
	}
	roomy(cs)
	fail := errors.New("EMFILE")
	opens := 0
	cs.openDir = func(dir string) (*os.File, error) {
		opens++
		if opens == 1 {
			return nil, fail
		}
		return os.Open(dir)
	}
	b := []byte("chunk open")
	h := sha256.Sum256(b)
	sha := hex.EncodeToString(h[:])
	if err := cs.putLocal(sha, b); !errors.Is(err, fail) {
		t.Fatalf("put: %v, want the dir open failure", err)
	}
	if err := cs.putLocal(sha, b); err != nil {
		t.Fatalf("retry: %v", err)
	}
	if opens != 2 {
		t.Fatalf("the dir was opened %d times in all, want 2 (the retry must sync again)", opens)
	}
}

// Two puts of one chunk: the second must not ack while the first is still
// making the dir entry durable, and must fail when that fsync fails.
func TestSameChunkPutWaitsForDirFsync(t *testing.T) {
	cs, err := NewChunkStore(t.TempDir(), true, "")
	if err != nil {
		t.Fatal(err)
	}
	roomy(cs)
	fail := errors.New("EIO")
	entered, release := make(chan struct{}), make(chan struct{})
	cs.syncDir = func(d *os.File) error {
		close(entered)
		<-release
		return fail
	}
	b := []byte("chunk raced")
	h := sha256.Sum256(b)
	sha := hex.EncodeToString(h[:])
	first, second := make(chan error, 1), make(chan error, 1)
	go func() { first <- cs.putLocal(sha, b) }()
	<-entered // the file is renamed; its dir fsync is in flight
	go func() { second <- cs.putLocal(sha, b) }()
	select {
	case err := <-second:
		t.Fatalf("second put returned (%v) before the first's dir fsync finished", err)
	case <-time.After(100 * time.Millisecond):
	}
	close(release)
	if err := <-first; !errors.Is(err, fail) {
		t.Fatalf("first put: %v, want the fsync failure", err)
	}
	if err := <-second; !errors.Is(err, fail) {
		t.Fatalf("second put: %v, want the fsync failure", err)
	}
}

// roomy: the store sees a disk with room, whatever the test machine has.
func roomy(cs *ChunkStore) {
	cs.disk.statfs = func(string) (uint64, uint64, error) { return 500 << 30, 1000 << 30, nil }
}
