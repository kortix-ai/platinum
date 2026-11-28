package metad

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
)

// TestChunkDirSymlink: a -chunks dir given as a symlink is scanned: its
// unconfirmed chunks are counted and uploaded.
func TestChunkDirSymlink(t *testing.T) {
	f, url := newFakeS3(t)
	base := t.TempDir()
	real := filepath.Join(base, "real")
	raw := randChunk(1000)
	sha := shaHex(raw)
	b := dedupe.Encode(raw)
	if err := os.MkdirAll(filepath.Join(real, sha[:2]), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(real, sha[:2], sha), b, 0o644); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(base, "link")
	if err := os.Symlink(real, link); err != nil {
		t.Fatal(err)
	}
	cs, quit := s3Store(t, link, url, "node", 0)
	defer close(quit)
	waitFor(t, "the symlinked dir's chunk uploaded", func() bool { return f.count() == 1 })
	if got, err := cs.Get(sha); err != nil || len(got) != len(b) {
		t.Fatalf("get through the store: %v", err)
	}
}

// TestChunkDiskReserve: below the free-space reserve new chunks are
// refused (and the store frees chunks S3 holds); above it they are taken.
func TestChunkDiskReserve(t *testing.T) {
	_, url := newFakeS3(t)
	cs, quit := s3Store(t, t.TempDir(), url, "s3", 0)
	defer close(quit)
	free := uint64(100 << 30)
	cs.disk.statfs = func(string) (uint64, uint64, error) { return free, 1000 << 30, nil }
	cs.disk.at.Store(0)
	a := randChunk(1000)
	if err := cs.putReplicated(shaHex(a), a); err != nil {
		t.Fatal(err)
	}
	free = 10 << 30 // reserve: 20 GiB (5% of 1000, capped)
	cs.disk.at.Store(0)
	c := randChunk(1000)
	if err := cs.putReplicated(shaHex(c), c); !errors.Is(err, ErrDiskLow) {
		t.Fatalf("put below the reserve: %v", err)
	}
	if _, err := os.Stat(cs.path(shaHex(c))); err == nil {
		t.Fatal("refused chunk was written")
	}
	// a's bytes are in S3 (durability s3): pressure evicts its local copy
	cs.disk.at.Store(0)
	cs.relieveDisk()
	if cs.Has(shaHex(a)) {
		t.Fatal("confirmed chunk kept under disk pressure")
	}
	if got, err := cs.getAny(shaHex(a)); err != nil || len(got) == 0 {
		t.Fatalf("read back from S3 under pressure: %v", err)
	}
	free = 100 << 30
	time.Sleep(300 * time.Millisecond)
	if err := cs.putReplicated(shaHex(c), c); err != nil {
		t.Fatalf("put after space came back: %v", err)
	}
}
