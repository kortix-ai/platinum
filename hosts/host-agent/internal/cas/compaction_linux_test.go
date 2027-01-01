//go:build linux

package cas

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
	"golang.org/x/sys/unix"
)

func TestMaterializeCompactsTemplateInBackgroundAtomically(t *testing.T) {
	if !holesSupported(t, t.TempDir()) {
		t.Skip("filesystem under test does not report holes")
	}
	r := newRig(t, "tpl_compact_background")
	blob, _ := zeroChunkContent()
	r.publish(blob)
	r.stub.fn = alwaysETag(r.fake.etagOf(r.manifest))

	beforeRename := make(chan struct{})
	releaseRename := make(chan struct{})
	type outcome struct {
		result compactionResult
		err    error
	}
	compactDone := make(chan outcome, 1)
	var lowered atomic.Bool
	var compactCalls atomic.Int32
	r.m.fileExtents = func(string) (int, error) { return compactionExtentThreshold + 1, nil }
	r.m.compactFile = func(ctx context.Context, path string, lowerIO func() (bool, func())) (compactionResult, error) {
		compactCalls.Add(1)
		if lowerIO == nil {
			err := errors.New("compaction did not receive a LowerIOPriority callback")
			compactDone <- outcome{err: err}
			return compactionResult{}, err
		}
		result, err := compactTemplateFileBeforeRename(ctx, path, func() (bool, func()) {
			lowered.Store(true)
			return true, func() {}
		}, func(string) error {
			close(beforeRename)
			<-releaseRename
			return nil
		})
		compactDone <- outcome{result: result, err: err}
		return result, err
	}

	ctx := chunkclass.With(context.Background(), chunkclass.Labels{Class: chunkclass.Template, Cause: chunkclass.CauseCreate})
	materialized := make(chan error, 1)
	go func() {
		materialized <- r.m.MaterializeFrom(ctx, r.bucket, r.tplID, r.manifest, r.rootfs, int64(len(blob)))
	}()
	select {
	case err := <-materialized:
		if err != nil {
			t.Fatalf("materialize: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("materialize waited for background compaction")
	}
	old, err := os.Open(r.rootfs)
	if err != nil {
		t.Fatalf("open materialized rootfs: %v", err)
	}
	defer old.Close()
	oldInfo, err := old.Stat()
	if err != nil {
		t.Fatalf("stat materialized rootfs: %v", err)
	}

	select {
	case <-beforeRename:
	case got := <-compactDone:
		if got.result.skipped != "" {
			t.Skipf("compaction skipped on test filesystem: %s", got.result.skipped)
		}
		t.Fatalf("background compaction failed before its commit boundary: %v", got.err)
	case <-time.After(10 * time.Second):
		t.Fatal("background compaction did not reach its commit boundary")
	}
	stillOriginal, err := os.Stat(r.rootfs)
	if err != nil {
		t.Fatalf("stat rootfs before compact rename: %v", err)
	}
	if !os.SameFile(oldInfo, stillOriginal) {
		t.Fatal("rootfs path changed before the compaction's atomic rename")
	}
	// The already-materialized fast path is what every later create takes. It
	// must neither wait for this blocked background rewrite nor launch another.
	if err := r.m.MaterializeFrom(ctx, r.bucket, r.tplID, r.manifest, r.rootfs, int64(len(blob))); err != nil {
		t.Fatalf("fresh materialize while compaction is running: %v", err)
	}
	freshInfo, err := os.Stat(r.rootfs)
	if err != nil {
		t.Fatalf("stat rootfs after fresh materialize: %v", err)
	}
	if !os.SameFile(oldInfo, freshInfo) {
		t.Fatal("fresh materialize replaced the inode while compaction was blocked")
	}
	if got := compactCalls.Load(); got != 1 {
		t.Fatalf("compactions started = %d, want exactly 1", got)
	}
	close(releaseRename)
	select {
	case got := <-compactDone:
		if got.err != nil {
			t.Fatalf("background compaction: %v", got.err)
		}
		if got.result.skipped != "" {
			t.Skipf("compaction skipped on test filesystem: %s", got.result.skipped)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("background compaction did not finish")
	}

	compactedInfo, err := os.Stat(r.rootfs)
	if err != nil {
		t.Fatalf("stat compacted rootfs: %v", err)
	}
	if os.SameFile(oldInfo, compactedInfo) {
		t.Fatal("compaction did not atomically replace the materialized inode")
	}
	if got, err := os.ReadFile(r.rootfs); err != nil {
		t.Fatalf("read compacted rootfs: %v", err)
	} else if !bytes.Equal(got, blob) {
		t.Fatal("compacted rootfs bytes differ from the clone-assembled bytes")
	}
	oldBytes := make([]byte, len(blob))
	if _, err := old.ReadAt(oldBytes, 0); err != nil {
		t.Fatalf("read old inode after replacement: %v", err)
	}
	if !bytes.Equal(oldBytes, blob) {
		t.Fatal("atomic replacement modified the already-open original inode")
	}
	assertHoleAt(t, r.rootfs, int64(ChunkSize), int64(ChunkSize)*3)
	if !lowered.Load() {
		t.Fatal("compaction did not run through the idle-I/O LowerIOPriority mechanism")
	}
	if matches, err := filepath.Glob(filepath.Join(r.dir, ".rootfs.ext4.compact-*")); err != nil {
		t.Fatalf("glob compaction temps: %v", err)
	} else if len(matches) != 0 {
		t.Fatalf("compaction left temporary files behind: %v", matches)
	}
}

func TestCompactTemplateFailureOrInterruptionLeavesOriginalUntouched(t *testing.T) {
	if !holesSupported(t, t.TempDir()) {
		t.Skip("filesystem under test does not report holes")
	}
	dir := t.TempDir()
	path := filepath.Join(dir, "rootfs.ext4")
	want := make([]byte, ChunkSize*4)
	for i := 0; i < ChunkSize; i++ {
		want[i] = 0x5a
		want[ChunkSize*3+i] = 0xa5
	}
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(int64(len(want))); err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteAt(want[:ChunkSize], 0); err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteAt(want[ChunkSize*3:], int64(ChunkSize)*3); err != nil {
		t.Fatal(err)
	}
	if err := f.Sync(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	original, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}

	interrupted := errors.New("injected interruption before rename")
	result, err := compactTemplateFileBeforeRename(context.Background(), path, func() (bool, func()) {
		return true, func() {}
	}, func(string) error { return interrupted })
	if result.skipped != "" {
		t.Skipf("compaction skipped on test filesystem: %s", result.skipped)
	}
	if !errors.Is(err, interrupted) {
		t.Fatalf("compaction error = %v, want injected interruption", err)
	}
	after, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if !os.SameFile(original, after) {
		t.Fatal("failed compaction replaced the original inode")
	}
	if got, err := os.ReadFile(path); err != nil {
		t.Fatal(err)
	} else if !bytes.Equal(got, want) {
		t.Fatal("failed compaction changed the original bytes")
	}
	assertHoleAt(t, path, int64(ChunkSize), int64(ChunkSize)*3)
	if matches, err := filepath.Glob(filepath.Join(dir, ".rootfs.ext4.compact-*")); err != nil {
		t.Fatal(err)
	} else if len(matches) != 0 {
		t.Fatalf("failed compaction left temporary files behind: %v", matches)
	}
}

func assertHoleAt(t *testing.T, path string, from, nextData int64) {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	got, err := unix.Seek(int(f.Fd()), from, unix.SEEK_DATA)
	if err != nil {
		t.Fatalf("SEEK_DATA from expected hole: %v", err)
	}
	if got < nextData {
		t.Fatalf("data begins at %d inside expected hole [%d,%d)", got, from, nextData)
	}
}

// A compacted template leaves nothing in the page cache: sandboxes reflink it
// into their own inodes, so its cache would only evict what they use.
func TestCompactTemplateLeavesTheResultUncached(t *testing.T) {
	if !holesSupported(t, t.TempDir()) {
		t.Skip("filesystem under test does not report holes")
	}
	path := filepath.Join(t.TempDir(), "rootfs.ext4")
	content := make([]byte, ChunkSize*4)
	for i := range content[:ChunkSize*2] {
		content[i] = byte(i%249 + 1)
	}
	if err := os.WriteFile(path, content[:ChunkSize*2], 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(path, int64(len(content))); err != nil {
		t.Fatal(err)
	}
	result, err := compactTemplateFile(context.Background(), path, nil)
	if result.skipped != "" {
		t.Skipf("compaction skipped on test filesystem: %s", result.skipped)
	}
	if err != nil {
		t.Fatal(err)
	}
	if got, all := residentPages(t, path), len(content)/os.Getpagesize(); got != 0 {
		t.Fatalf("compacted template: %d of %d pages still cached", got, all)
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, content) {
		t.Fatal("compacted template differs from the original")
	}
}
