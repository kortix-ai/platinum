package cas

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
)

func seedTestManifest(data []byte) *Manifest {
	m := &Manifest{Version: ManifestVersion, ChunkSize: ChunkSize, TotalSize: int64(len(data)), HashAlgo: "sha256"}
	for off := 0; off < len(data); off += ChunkSize {
		end := off + ChunkSize
		if end > len(data) {
			end = len(data)
		}
		sum := sha256.Sum256(data[off:end])
		m.Chunks = append(m.Chunks, hex.EncodeToString(sum[:]))
	}
	m.ChunkCount = len(m.Chunks)
	return m
}
func seedCopyForTest(t *testing.T) {
	t.Helper()
	prev := seedClone
	seedClone = func(dst, src *os.File) error {
		info, err := src.Stat()
		if err != nil {
			return err
		}
		_, err = io.Copy(dst, io.NewSectionReader(src, 0, info.Size()))
		return err
	}
	t.Cleanup(func() { seedClone = prev })
}
func makeTestSeed(t *testing.T, root string, data []byte) string {
	t.Helper()
	p := filepath.Join(root, "tpl", "rootfs.ext4")
	if err := os.MkdirAll(filepath.Dir(p), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, data, 0600); err != nil {
		t.Fatal(err)
	}
	f, err := os.Open(p)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		t.Fatal(err)
	}
	rememberTemplateSeed(f, info, p, seedTestManifest(data))
	if _, err := os.Stat(p + seedSuffix + ".json"); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestSeedRestoreOverlaysDataAndZeros(t *testing.T) {
	seedCopyForTest(t)
	r := newRig(t, "seed-restore")
	base := bytes.Repeat([]byte{0x61}, 10*ChunkSize+ChunkSize/2)
	root := filepath.Join(r.dir, "templates")
	p := makeTestSeed(t, root, base)
	// Live template preparation keeps old sidecars but must not affect seed.
	if err := os.WriteFile(p, bytes.Repeat([]byte{0x71}, len(base)), 0600); err != nil {
		t.Fatal(err)
	}
	target := append([]byte(nil), base...)
	clear(target[ChunkSize : 2*ChunkSize])
	copy(target[3*ChunkSize:4*ChunkSize], bytes.Repeat([]byte{0x62}, ChunkSize))
	r.publish(target)
	r.m.seedTemplateRoot = root
	ctx := chunkclass.WithClass(context.Background(), chunkclass.SnapRootfs)
	if err := r.m.MaterializeWith(ctx, MaterializeRequest{Bucket: r.bucket, TemplateID: r.tplID, ManifestS3Key: r.manifest, RootfsPath: r.rootfs, ExpectedSize: int64(len(target))}); err != nil {
		t.Fatal(err)
	}
	r.assertRootfs(target, "seed overlay")
	if got := r.fake.getCount(); got != 2 {
		t.Fatalf("GETs=%d want manifest + one changed data chunk", got)
	}
}

func TestSeedChangedToZeroShortTail(t *testing.T) {
	seedCopyForTest(t)
	root := t.TempDir()
	base := bytes.Repeat([]byte{0x61}, 10*ChunkSize+ChunkSize/2)
	makeTestSeed(t, root, base)
	target := append([]byte(nil), base...)
	clear(target[10*ChunkSize:])
	dst, err := os.CreateTemp(t.TempDir(), "out")
	if err != nil {
		t.Fatal(err)
	}
	defer dst.Close()
	if err := dst.Truncate(int64(len(target))); err != nil {
		t.Fatal(err)
	}
	seed, err := seedTemplate(context.Background(), root, dst, seedTestManifest(target))
	if err != nil || seed == nil {
		t.Fatalf("seed=%v err=%v", seed, err)
	}
	got, err := os.ReadFile(dst.Name())
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, target) {
		t.Fatal("short zero tail preserved template data")
	}
}

func TestSeedRejectsMutationAndCloneFailure(t *testing.T) {
	seedCopyForTest(t)
	root := t.TempDir()
	base := bytes.Repeat([]byte{0x61}, 2*ChunkSize)
	p := makeTestSeed(t, root, base)
	dst, err := os.CreateTemp(t.TempDir(), "out")
	if err != nil {
		t.Fatal(err)
	}
	defer dst.Close()
	if err := dst.Truncate(int64(len(base))); err != nil {
		t.Fatal(err)
	}
	// Simulate partial writes before a clone error: reset must clear all bytes.
	seedClone = func(dst, src *os.File) error {
		_, _ = dst.WriteAt([]byte("stale"), 0)
		return errors.New("clone refused")
	}
	if seed, err := seedTemplate(context.Background(), root, dst, seedTestManifest(base)); err != nil || seed != nil {
		t.Fatalf("seed=%v err=%v", seed, err)
	}
	got, _ := os.ReadFile(dst.Name())
	if !bytes.Equal(got, make([]byte, len(base))) {
		t.Fatal("failed clone left stale bytes")
	}
	// A changed inode version must never be accepted even when manifest matches.
	if err := os.Chmod(p+seedSuffix, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p+seedSuffix, bytes.Repeat([]byte{0x62}, len(base)), 0600); err != nil {
		t.Fatal(err)
	}
	called := false
	seedClone = func(dst, src *os.File) error { called = true; return nil }
	if seed, err := seedTemplate(context.Background(), root, dst, seedTestManifest(base)); err != nil || seed != nil || called {
		t.Fatalf("mutated seed used: seed=%v err=%v called=%v", seed, err, called)
	}
}

func TestSeedMaterializeCapturesTemplate(t *testing.T) {
	seedCopyForTest(t)
	r := newRig(t, "capture-template")
	root := filepath.Join(r.dir, "templates")
	r.rootfs = filepath.Join(root, "tpl", "rootfs.ext4")
	r.m.seedTemplateRoot = root
	data := bytes.Repeat([]byte{0x63}, ChunkSize)
	r.publish(data)
	ctx := chunkclass.WithClass(context.Background(), chunkclass.Template)
	if err := r.m.MaterializeFrom(ctx, r.bucket, r.tplID, r.manifest, r.rootfs, int64(len(data))); err != nil {
		t.Fatal(err)
	}
	seed, err := os.ReadFile(r.rootfs + seedSuffix)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(seed, data) {
		t.Fatal("captured template differs")
	}
}
