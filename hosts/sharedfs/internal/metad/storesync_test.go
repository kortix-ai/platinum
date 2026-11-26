package metad

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"testing"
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
