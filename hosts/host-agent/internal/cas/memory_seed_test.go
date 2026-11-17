package cas

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
)

func setupMemorySeed(t *testing.T) {
	t.Helper()
	seedCopyForTest(t)
	withChunkCache(t, t.TempDir())
	memorySeeds.Lock()
	clearMemorySeedLocked()
	memorySeeds.Unlock()
	t.Cleanup(func() { memorySeeds.Lock(); clearMemorySeedLocked(); memorySeeds.Unlock() })
}
func captureMemorySeed(t *testing.T, data []byte) {
	t.Helper()
	if err := os.MkdirAll(LocalChunkDir, 0755); err != nil {
		t.Fatal(err)
	}
	f, err := os.CreateTemp(t.TempDir(), "memory")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if _, err = f.Write(data); err != nil {
		t.Fatal(err)
	}
	fi, _ := f.Stat()
	rememberMemorySeed(context.Background(), f, fi, seedTestManifest(data))
	memorySeeds.Lock()
	defer memorySeeds.Unlock()
	if memorySeeds.entry == nil {
		t.Fatal("no memory seed")
	}
	if _, err := memorySeeds.entry.file.WriteAt([]byte("bad"), 0); err == nil {
		t.Fatal("seed descriptor writable")
	}
	if _, err := os.Stat(memorySeeds.entry.file.Name()); !os.IsNotExist(err) {
		t.Fatalf("seed not unlinked: %v", err)
	}
}
func TestMemorySeedExactMaterializeAndIdentityMiss(t *testing.T) {
	setupMemorySeed(t)
	r := newRig(t, "memory-seed")
	data := bytes.Repeat([]byte{0x57}, 2*ChunkSize+37)
	captureMemorySeed(t, data)
	r.publish(data)
	m := seedTestManifest(data)
	_, sha, _ := m.Encode()
	var stats MaterializeStats
	err := r.m.MaterializeWith(chunkclass.WithClass(context.Background(), chunkclass.SnapMem), MaterializeRequest{Bucket: r.bucket, TemplateID: r.tplID, ManifestS3Key: r.manifest, RootfsPath: r.rootfs, ExpectedSize: int64(len(data)), ManifestSHA256: sha, Stats: &stats})
	if err != nil {
		t.Fatal(err)
	}
	r.assertRootfs(data, "exact memory seed")
	if stats.L1Clone != 0 || r.fake.getCount() != 1 {
		t.Fatalf("seed missed: stats=%+v GETs=%d", stats, r.fake.getCount())
	}
	dst, _ := os.CreateTemp(t.TempDir(), "out")
	defer dst.Close()
	dst.Truncate(int64(len(data)))
	ok, err := cloneMemorySeed(context.Background(), dst, "different", int64(len(data)))
	if ok || err != nil {
		t.Fatalf("identity miss=%t %v", ok, err)
	}
}
func TestMemorySeedFailedCloneResetsAndExpiry(t *testing.T) {
	setupMemorySeed(t)
	data := bytes.Repeat([]byte{0x63}, ChunkSize)
	captureMemorySeed(t, data)
	_, sha, _ := seedTestManifest(data).Encode()
	dst, _ := os.CreateTemp(t.TempDir(), "out")
	defer dst.Close()
	dst.Truncate(int64(len(data)))
	seedClone = func(dst, src *os.File) error { dst.WriteAt([]byte("stale"), 0); return errors.New("unsupported") }
	ok, err := cloneMemorySeed(context.Background(), dst, sha, int64(len(data)))
	got, _ := os.ReadFile(dst.Name())
	if ok || err != nil || !bytes.Equal(got, make([]byte, len(data))) {
		t.Fatalf("partial clone survived: %t %v", ok, err)
	}
	seedClone = func(dst, src *os.File) error {
		fi, err := src.Stat()
		if err != nil {
			return err
		}
		_, err = io.Copy(dst, io.NewSectionReader(src, 0, fi.Size()))
		return err
	}
	captureMemorySeed(t, data)
	memorySeeds.Lock()
	memorySeeds.entry.expires = time.Now().Add(-time.Second)
	memorySeeds.Unlock()
	ok, err = cloneMemorySeed(context.Background(), dst, sha, int64(len(data)))
	if ok || err != nil {
		t.Fatalf("expired used: %t %v", ok, err)
	}
}
func TestMemorySeedRejectsChangedBytesAndCancelledCapture(t *testing.T) {
	setupMemorySeed(t)
	if err := os.MkdirAll(LocalChunkDir, 0755); err != nil {
		t.Fatal(err)
	}
	data := bytes.Repeat([]byte{0x64}, ChunkSize+19)
	f, _ := os.CreateTemp(t.TempDir(), "source")
	defer f.Close()
	f.Write(data)
	info, _ := f.Stat()
	original := seedClone
	seedClone = func(dst, src *os.File) error {
		if err := original(dst, src); err != nil {
			return err
		}
		_, err := dst.WriteAt([]byte("bad"), 0)
		return err
	}
	rememberMemorySeed(context.Background(), f, info, seedTestManifest(data))
	memorySeeds.Lock()
	present := memorySeeds.entry != nil
	memorySeeds.Unlock()
	if present {
		t.Fatal("accepted unverified clone")
	}
	seedClone = original
	f.WriteAt([]byte("new"), 0)
	rememberMemorySeed(context.Background(), f, info, seedTestManifest(data))
	memorySeeds.Lock()
	present = memorySeeds.entry != nil
	memorySeeds.Unlock()
	if present {
		t.Fatal("accepted changed source")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	now, _ := f.Stat()
	rememberMemorySeed(ctx, f, now, seedTestManifest(data))
	memorySeeds.Lock()
	present = memorySeeds.entry != nil
	memorySeeds.Unlock()
	if present {
		t.Fatal("accepted cancelled capture")
	}
}
func TestMemorySeedAdmissionAndBound(t *testing.T) {
	setupMemorySeed(t)
	data := bytes.Repeat([]byte{0x41}, ChunkSize)
	f, _ := os.CreateTemp(t.TempDir(), "source")
	defer f.Close()
	f.Write(data)
	info, _ := f.Stat()
	old := CacheAdmit
	CacheAdmit = func() bool { return false }
	defer func() { CacheAdmit = old }()
	rememberMemorySeed(context.Background(), f, info, seedTestManifest(data))
	memorySeeds.Lock()
	present := memorySeeds.entry != nil
	memorySeeds.Unlock()
	if present {
		t.Fatal("admission ignored")
	}
	CacheAdmit = old
	m := seedTestManifest(data)
	m.TotalSize = memorySeedMaxBytes + 1
	rememberMemorySeed(context.Background(), f, info, m)
	memorySeeds.Lock()
	present = memorySeeds.entry != nil
	memorySeeds.Unlock()
	if present {
		t.Fatal("bound ignored")
	}
}
