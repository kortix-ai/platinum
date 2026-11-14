package cas

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
)

func installCopyClone(t *testing.T) {
	t.Helper()
	orig := cloneSourceForCache
	cloneSourceForCache = func(dst, src *os.File, offset, length int64) error {
		data := make([]byte, length)
		if _, err := src.ReadAt(data, offset); err != nil {
			return err
		}
		_, err := dst.WriteAt(data, 0)
		return err
	}
	t.Cleanup(func() { cloneSourceForCache = orig })
}

func TestPrimeSourceRangeVerifiedPublication(t *testing.T) {
	withChunkCache(t, t.TempDir())
	installCopyClone(t)
	data := bytes.Repeat([]byte{0x64}, 8192)
	sum := sha256.Sum256(data)
	sha := hex.EncodeToString(sum[:])
	src, err := os.CreateTemp(t.TempDir(), "source")
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	src.Write(bytes.Repeat([]byte{0x22}, 4096))
	src.Write(data)
	if !primeSourceRange(sha, data, src, 4096) {
		t.Fatal("did not publish verified range")
	}
	got, err := os.ReadFile(LocalChunkPath(sha))
	if err != nil || !bytes.Equal(got, data) {
		t.Fatalf("bad cache %v", err)
	}
	fi, _ := os.Stat(LocalChunkPath(sha))
	if fi.Mode().Perm() != 0644 {
		t.Fatal(fi.Mode())
	}
	os.Remove(LocalChunkPath(sha))
	// A changed source must NOT be named by the digest of earlier ReadAt bytes.
	src.WriteAt([]byte{0x33}, 4096)
	if primeSourceRange(sha, data, src, 4096) {
		t.Fatal("accepted mutated source")
	}
	if _, err := os.Stat(LocalChunkPath(sha)); !os.IsNotExist(err) {
		t.Fatal("published unverified bytes")
	}
	primeLocalCache(sha, data)
	got, err = os.ReadFile(LocalChunkPath(sha))
	if err != nil || !bytes.Equal(got, data) {
		t.Fatal("byte fallback failed")
	}
	files, _ := filepath.Glob(LocalChunkPath(sha) + ".tmp.*")
	if len(files) != 0 {
		t.Fatal("temp leak", files)
	}
}

func TestPrimeSourceRangeFailureAndAdmit(t *testing.T) {
	withChunkCache(t, t.TempDir())
	installCopyClone(t)
	data := bytes.Repeat([]byte{0x55}, 4096)
	sum := sha256.Sum256(data)
	sha := hex.EncodeToString(sum[:])
	src, err := os.CreateTemp(t.TempDir(), "source")
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	src.Write(data)
	cloneSourceForCache = func(*os.File, *os.File, int64, int64) error { return errors.New("no reflink") }
	if primeSourceRange(sha, data, src, 0) {
		t.Fatal("did not request byte fallback")
	}
	files, _ := filepath.Glob(LocalChunkPath(sha) + ".tmp.*")
	if len(files) != 0 {
		t.Fatal("temp leak")
	}
	old := CacheAdmit
	CacheAdmit = func() bool { return false }
	defer func() { CacheAdmit = old }()
	if !primeSourceRange(sha, data, src, 0) {
		t.Fatal("refused cache requested extra writer")
	}
	if _, err := os.Stat(LocalChunkPath(sha)); !os.IsNotExist(err) {
		t.Fatal("ignored refusal")
	}
}

func TestUploadSourceCloneScopeOffsetsAndS3Ordering(t *testing.T) {
	withChunkCache(t, t.TempDir())
	store, up := newUploadTestStore(t)
	installCopyClone(t)
	copyClone := cloneSourceForCache
	var mu sync.Mutex
	var offsets []int64
	cloneSourceForCache = func(dst, src *os.File, offset, length int64) error {
		// Authoritative upload must precede each cache operation.
		payload := make([]byte, length)
		if _, err := src.ReadAt(payload, offset); err != nil {
			return err
		}
		sum := sha256.Sum256(payload)
		if !store.has(ChunkKey(up.KeyPrefix(), hex.EncodeToString(sum[:]))) {
			return errors.New("cache before S3")
		}
		mu.Lock()
		offsets = append(offsets, offset)
		mu.Unlock()
		return copyClone(dst, src, offset, length)
	}
	path := chunkFile(t, filepath.Join(t.TempDir(), "src"), 0x31, 0x32)
	m, err := ChunkAndUpload(context.Background(), up, path, "source-clone", UploadOptions{Class: chunkclass.SnapMem, CloneSourceCache: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(offsets) != 2 || offsets[0] == offsets[1] {
		t.Fatalf("offsets %v", offsets)
	}
	for i, sha := range m.Chunks {
		got, err := os.ReadFile(LocalChunkPath(sha))
		if err != nil || !bytes.Equal(got, bytes.Repeat([]byte{byte(0x31 + i)}, ChunkSize)) {
			t.Fatal("wrong cache range", err)
		}
	}
	// Explicit flag cannot affect rootfs/template/default callers.
	for _, class := range []string{"", chunkclass.Template, chunkclass.SnapRootfs} {
		for _, sha := range m.Chunks {
			os.Remove(LocalChunkPath(sha))
		}
		offsets = nil
		if _, err := ChunkAndUpload(context.Background(), up, path, "other", UploadOptions{Class: class, CloneSourceCache: true}); err != nil {
			t.Fatal(err)
		}
		if len(offsets) != 0 {
			t.Fatalf("clone for %q", class)
		}
	}
}

func TestUploadSourceCloneCancellationJoinsWriter(t *testing.T) {
	withChunkCache(t, t.TempDir())
	_, up := newUploadTestStore(t)
	installCopyClone(t)
	copyClone := cloneSourceForCache
	started, release, done := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	var once sync.Once
	cloneSourceForCache = func(dst, src *os.File, offset, length int64) error {
		close(started)
		<-release
		return copyClone(dst, src, offset, length)
	}
	path := chunkFile(t, filepath.Join(t.TempDir(), "src"), 0x37)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	defer once.Do(func() { close(release) })
	go func() {
		_, err := ChunkAndUpload(ctx, up, path, "cancel-clone", UploadOptions{Class: chunkclass.SnapMem, CloneSourceCache: true})
		done <- err
	}()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("not started")
	}
	cancel()
	select {
	case <-done:
		t.Fatal("writer outlived upload")
	case <-time.After(100 * time.Millisecond):
	}
	once.Do(func() { close(release) })
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("not joined")
	}
}
