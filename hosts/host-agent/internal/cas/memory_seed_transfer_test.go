//go:build linux

package cas

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
)

func transferableSeed(t *testing.T) (string, []byte, os.FileInfo) {
	t.Helper()
	setupMemorySeed(t)
	data := bytes.Repeat([]byte{0x5b}, 2*ChunkSize+37)
	captureMemorySeed(t, data)
	memorySeeds.Lock()
	entry := memorySeeds.entry
	info, err := entry.file.Stat()
	linkable := entry.linkable
	memorySeeds.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	if !linkable {
		t.Skip("O_TMPFILE unsupported")
	}
	_, digest, _ := seedTestManifest(data).Encode()
	return digest, data, info
}

func TestMemorySeedTransferExclusiveInodeAndBytes(t *testing.T) {
	digest, data, original := transferableSeed(t)
	path := filepath.Join(t.TempDir(), "attempt")
	f, ok := takeMemorySeed(context.Background(), path, digest, int64(len(data)))
	if !ok {
		t.Fatal("verified anonymous inode not transferred")
	}
	defer f.Close()
	info, _ := f.Stat()
	if !os.SameFile(original, info) {
		t.Fatal("transfer copied/cloned instead of retaining inode")
	}
	got, _ := os.ReadFile(path)
	if !bytes.Equal(got, data) {
		t.Fatal("transfer bytes differ")
	}
	if info.Mode().Perm() != 0600 {
		t.Fatalf("mode=%v", info.Mode())
	}
	if _, err := f.WriteAt([]byte("new"), 0); err != nil {
		t.Fatal(err)
	}
	if other, ok := takeMemorySeed(context.Background(), filepath.Join(t.TempDir(), "second"), digest, int64(len(data))); ok {
		other.Close()
		t.Fatal("writable inode shared")
	}
	memorySeeds.Lock()
	present := memorySeeds.entry != nil
	memorySeeds.Unlock()
	if present {
		t.Fatal("cache retained writable inode")
	}
}

func TestMemorySeedTransferMissCancelAndLinkFailureKeepFallback(t *testing.T) {
	digest, data, _ := transferableSeed(t)
	path := filepath.Join(t.TempDir(), "attempt")
	if _, ok := takeMemorySeed(context.Background(), path, "wrong", int64(len(data))); ok {
		t.Fatal("wrong digest")
	}
	if _, ok := takeMemorySeed(context.Background(), path, digest, int64(len(data))+1); ok {
		t.Fatal("wrong size")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, ok := takeMemorySeed(ctx, path, digest, int64(len(data))); ok {
		t.Fatal("cancel ignored")
	}
	if _, ok := takeMemorySeed(context.Background(), filepath.Join(path, "missing"), digest, int64(len(data))); ok {
		t.Fatal("missing parent accepted")
	}
	dst, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	defer dst.Close()
	if err := dst.Truncate(int64(len(data))); err != nil {
		t.Fatal(err)
	}
	ok, err := cloneMemorySeed(context.Background(), dst, digest, int64(len(data)))
	if !ok || err != nil {
		t.Fatalf("fallback lost: %v %v", ok, err)
	}
	got, _ := os.ReadFile(path)
	if !bytes.Equal(got, data) {
		t.Fatal("fallback bytes")
	}
}

func TestMemorySeedTransferOneConcurrentConsumer(t *testing.T) {
	digest, data, _ := transferableSeed(t)
	dir := t.TempDir()
	var wg sync.WaitGroup
	results := make(chan bool, 8)
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			f, ok := takeMemorySeed(context.Background(), filepath.Join(dir, string(rune('a'+i))), digest, int64(len(data)))
			if f != nil {
				f.Close()
			}
			results <- ok
		}(i)
	}
	wg.Wait()
	close(results)
	wins := 0
	for ok := range results {
		if ok {
			wins++
		}
	}
	if wins != 1 {
		t.Fatalf("transfers=%d", wins)
	}
}

func TestMemorySeedTransferMaterializePreservesVerifiedInode(t *testing.T) {
	digest, data, original := transferableSeed(t)
	r := newRig(t, "memory-transfer")
	r.publish(data)
	err := r.m.MaterializeWith(chunkclass.WithClass(context.Background(), chunkclass.SnapMem), MaterializeRequest{Bucket: r.bucket, TemplateID: r.tplID, ManifestS3Key: r.manifest, RootfsPath: r.rootfs, ExpectedSize: int64(len(data)), ManifestSHA256: digest})
	if err != nil {
		t.Fatal(err)
	}
	r.assertRootfs(data, "transfer")
	info, err := os.Stat(r.rootfs)
	if err != nil {
		t.Fatal(err)
	}
	if !os.SameFile(info, original) {
		t.Fatal("materializer invalidated verified inode residency with a clone")
	}
	if r.fake.getCount() != 1 {
		t.Fatalf("GETs=%d", r.fake.getCount())
	}
}

func TestMemorySeedTransferRejectsVersionChangeAndExpiry(t *testing.T) {
	for _, mode := range []string{"version", "expired"} {
		t.Run(mode, func(t *testing.T) {
			digest, data, _ := transferableSeed(t)
			memorySeeds.Lock()
			if mode == "version" {
				memorySeeds.entry.version.Changed++
			} else {
				memorySeeds.entry.expires = time.Now().Add(-time.Second)
			}
			memorySeeds.Unlock()
			path := filepath.Join(t.TempDir(), "attempt")
			if f, ok := takeMemorySeed(context.Background(), path, digest, int64(len(data))); ok {
				f.Close()
				t.Fatal("stale seed transferred")
			}
			if _, err := os.Stat(path); !os.IsNotExist(err) {
				t.Fatalf("miss left path: %v", err)
			}
			memorySeeds.Lock()
			present := memorySeeds.entry != nil
			memorySeeds.Unlock()
			if present {
				t.Fatal("invalid seed retained")
			}
		})
	}
}
