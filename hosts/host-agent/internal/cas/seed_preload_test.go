package cas

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestSeedPreloadRetainsFingerprintAndZeros(t *testing.T) {
	seedCopyForTest(t)
	root := t.TempDir()
	base := bytes.Repeat([]byte{0x61}, 10*ChunkSize+17)
	p := makeTestSeed(t, root, base)
	get, join := startSeedRecordLoad(context.Background(), root)
	defer join()
	records := get()
	if len(records) != 1 {
		t.Fatalf("records=%d", len(records))
	}
	target := append([]byte(nil), base...)
	clear(target[len(target)-17:])
	dst, err := os.CreateTemp(t.TempDir(), "out")
	if err != nil {
		t.Fatal(err)
	}
	defer dst.Close()
	if err := dst.Truncate(int64(len(target))); err != nil {
		t.Fatal(err)
	}
	seeded, err := seedTemplateFromRecords(context.Background(), dst, seedTestManifest(target), records)
	if err != nil || seeded == nil {
		t.Fatalf("seed=%v err=%v", seeded, err)
	}
	got, err := os.ReadFile(dst.Name())
	if err != nil || !bytes.Equal(got, target) {
		t.Fatal("changed-to-zero tail not cleared", err)
	}
	// A publisher can replace the seed while its record is being fetched. The
	// old record must never authorize this new inode, even if its path is equal.
	replacement := p + seedSuffix + ".replacement"
	if err := os.WriteFile(replacement, base, 0400); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(replacement, p+seedSuffix); err != nil {
		t.Fatal(err)
	}
	seeded, err = seedTemplateFromRecords(context.Background(), dst, seedTestManifest(base), records)
	if err != nil || seeded != nil {
		t.Fatalf("replacement trusted seed=%v err=%v", seeded, err)
	}
}

func TestSeedPreloadRejectsMalformedRecordAndCancellation(t *testing.T) {
	root := t.TempDir()
	p := filepath.Join(root, "tpl", "rootfs.ext4"+seedSuffix+".json")
	if err := os.MkdirAll(filepath.Dir(p), 0755); err != nil {
		t.Fatal(err)
	}
	m := seedTestManifest([]byte("small"))
	m.Chunks[0] = "invalid"
	b, _ := json.Marshal(seedRecord{Manifest: m})
	if err := os.WriteFile(p, b, 0600); err != nil {
		t.Fatal(err)
	}
	get, join := startSeedRecordLoad(context.Background(), root)
	if got := get(); len(got) != 0 {
		t.Fatal("invalid digest accepted")
	}
	join()
	join()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	get, join = startSeedRecordLoad(ctx, root)
	if got := get(); len(got) != 0 {
		t.Fatal("cancelled preload retained records")
	}
	join()
}
