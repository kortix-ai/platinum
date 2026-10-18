//go:build linux

package vold

import (
	"context"
	"encoding/binary"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
)

// countingStore is a memStore that counts its reads.
type countingStore struct {
	memStore
	gets atomic.Int64
}

func (s *countingStore) Get(ctx context.Context, org, sha string) ([]byte, error) {
	s.gets.Add(1)
	return s.memStore.Get(ctx, org, sha)
}

// prewarmFixture is a 16 MiB ext4-shaped image: block 0 holds the superblock
// and the descriptor table, block 3 the used part of the inode table, block 4
// the bitmaps, blocks 6..11 data (block 9 a duplicate of 8, block 10 a hole).
func prewarmFixture(t *testing.T) (*Daemon, *countingStore, CommitRef) {
	t.Helper()
	dir := t.TempDir()
	l1, err := NewL1(filepath.Join(dir, "l1"), 0)
	if err != nil {
		t.Fatal(err)
	}
	st := &countingStore{memStore: memStore{m: map[string][]byte{}}}
	d := &Daemon{cfg: Config{Store: st, DataDir: dir}, l1: l1, mounts: map[string]*Mount{}, raSem: make(chan struct{}, 8),
		l2: newL2Tier(context.Background(), nil), s3Queue: make(chan fastAckPut, 8)}
	d.ctx, d.cancel = context.WithCancel(context.Background())
	t.Cleanup(d.cancel)
	for _, sub := range []string{"images", "maps"} {
		if err := os.MkdirAll(filepath.Join(dir, sub), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	const fsBS = 4096
	img := EmptyImage(16 * BlockSize)
	blocks := map[int64][]byte{}
	b0 := make([]byte, BlockSize)
	sb := b0[1024:]
	binary.LittleEndian.PutUint32(sb[0x00:], 2048)              // inodes
	binary.LittleEndian.PutUint32(sb[0x04:], 16*BlockSize/fsBS) // blocks
	binary.LittleEndian.PutUint32(sb[0x14:], 0)                 // first data block
	binary.LittleEndian.PutUint32(sb[0x18:], 2)                 // 4 KiB
	binary.LittleEndian.PutUint32(sb[0x20:], 32768)             // blocks per group
	binary.LittleEndian.PutUint32(sb[0x28:], 2048)              // inodes per group
	binary.LittleEndian.PutUint16(sb[0x38:], ext4Magic)
	binary.LittleEndian.PutUint16(sb[0x58:], 256)
	binary.LittleEndian.PutUint32(sb[0x60:], ext4Incompat64Bit)
	binary.LittleEndian.PutUint16(sb[0xFE:], 64)
	gd := b0[fsBS:]                                             // the descriptor table is fs block 1
	binary.LittleEndian.PutUint32(gd[0x0:], 4*BlockSize/fsBS)   // block bitmap in block 4
	binary.LittleEndian.PutUint32(gd[0x4:], 4*BlockSize/fsBS+1) // inode bitmap
	binary.LittleEndian.PutUint32(gd[0x8:], 3*BlockSize/fsBS)   // inode table in block 3
	binary.LittleEndian.PutUint16(gd[0x1C:], 1024)              // half the inodes unused: 256 KiB of table
	blocks[0] = b0
	for _, i := range []int64{3, 4, 6, 7, 8, 11} {
		b := make([]byte, BlockSize)
		b[0], b[1] = byte(i), 0xAB
		blocks[i] = b
	}
	blocks[9] = blocks[8]
	for i, b := range blocks {
		h, _, _ := st.Put(context.Background(), "org", b)
		s, _ := ParseSha(h)
		img.Blocks[i] = s
	}
	desc, bodies := img.Describe(nil)
	for s, body := range bodies {
		if err := os.WriteFile(filepath.Join(dir, "maps", *desc.Segments[s]), body, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	raw := desc.Canonical()
	ref := CommitRef{CommitID: "vc_1", ImageSha: sum(raw).String(), SizeBytes: img.SizeBytes}
	if err := os.WriteFile(filepath.Join(dir, "images", ref.ImageSha), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	return d, st, ref
}

func TestExt4MetaBlocksFindsTablesAndBitmaps(t *testing.T) {
	d, _, ref := prewarmFixture(t)
	m, _, err := d.loadImage(context.Background(), "org", "vol_1", ref)
	if err != nil {
		t.Fatal(err)
	}
	req := PrewarmReq{OrgID: "org", VolumeID: "vol_1", Commit: ref}
	got, err := ext4MetaBlocks(func(off int64, p []byte) error { return d.readImage(context.Background(), req, m, off, p) }, m.SizeBytes)
	if err != nil {
		t.Fatal(err)
	}
	want := []int64{0, 3, 4}
	if len(got) != len(want) {
		t.Fatalf("meta blocks %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("meta blocks %v, want %v", got, want)
		}
	}
	order, meta := d.prewarmList(context.Background(), req, m)
	if meta != 3 || len(order) != 7 { // 0,3,4 then 6,7,8 (9 = 8),11
		t.Fatalf("order of %d with %d meta, want 7 with 3", len(order), meta)
	}
	if order[0] != m.Blocks[0] || order[1] != m.Blocks[3] || order[2] != m.Blocks[4] || order[3] != m.Blocks[6] {
		t.Fatal("metadata does not come first")
	}
}

func TestExt4MetaBlocksRefusesWhatIsNotExt4(t *testing.T) {
	zero := func(off int64, p []byte) error { clear(p); return nil }
	if got, err := ext4MetaBlocks(zero, 16*BlockSize); err == nil || len(got) != 1 || got[0] != 0 {
		t.Fatalf("got %v, %v; want [0] and an error", got, err)
	}
}

func TestPrewarmFillsL1OnceAndJoins(t *testing.T) {
	d, st, ref := prewarmFixture(t)
	req := PrewarmReq{OrgID: "org", VolumeID: "vol_1", Commit: ref}
	var wg sync.WaitGroup
	results := make([]PrewarmResult, 4)
	for i := range results {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			r, err := d.Prewarm(context.Background(), req)
			if err != nil {
				t.Error(err)
			}
			results[i] = r
		}(i)
	}
	wg.Wait()
	if n := st.gets.Load(); n != 7 {
		t.Fatalf("store read %d times, want each of the 7 distinct blocks once", n)
	}
	for _, r := range results {
		if r.Blocks != 7 || r.MetaBlocks != 3 || r.Failed != 0 || r.Skipped != 0 || r.Fetched+r.Local != 7 {
			t.Fatalf("result %+v", r)
		}
	}
	m, _, _ := d.loadImage(context.Background(), "org", "vol_1", ref)
	for i, s := range m.Blocks {
		if !s.IsZero() && !d.l1.Has("org", s.String()) {
			t.Fatalf("block %d not in L1 after the prewarm", i)
		}
	}
	// A second prewarm finds everything local and reads nothing.
	r, err := d.Prewarm(context.Background(), req)
	if err != nil || r.Local != 7 || r.Fetched != 0 || st.gets.Load() != 7 {
		t.Fatalf("second prewarm %+v, %v (store reads %d)", r, err, st.gets.Load())
	}
	// Drop empties the volume's blocks out of L1 again.
	r, err = d.Prewarm(context.Background(), PrewarmReq{OrgID: "org", VolumeID: "vol_1", Commit: ref, Drop: true})
	if err != nil || r.Dropped != 7 {
		t.Fatalf("drop %+v, %v", r, err)
	}
	if d.l1.Has("org", m.Blocks[6].String()) {
		t.Fatal("block still in L1 after the drop")
	}
}

func TestPrewarmStopsAtTheBudget(t *testing.T) {
	d, _, ref := prewarmFixture(t)
	r, err := d.Prewarm(context.Background(), PrewarmReq{OrgID: "org", VolumeID: "vol_1", Commit: ref, MaxBytes: 3 * BlockSize})
	if err != nil {
		t.Fatal(err)
	}
	// readImage pulled block 0 in to read the superblock; the budget covers 3 more.
	if r.Local != 1 || r.Fetched != 3 || r.Skipped != 3 {
		t.Fatalf("result %+v", r)
	}
}

func TestPrewarmPinnedBlockSurvivesDrop(t *testing.T) {
	d, _, ref := prewarmFixture(t)
	if _, err := d.Prewarm(context.Background(), PrewarmReq{OrgID: "org", VolumeID: "vol_1", Commit: ref}); err != nil {
		t.Fatal(err)
	}
	m, _, _ := d.loadImage(context.Background(), "org", "vol_1", ref)
	d.l1.Pin("org", m.Blocks[6].String())
	r, err := d.Prewarm(context.Background(), PrewarmReq{OrgID: "org", VolumeID: "vol_1", Commit: ref, Drop: true})
	if err != nil || r.Dropped != 6 || !d.l1.Has("org", m.Blocks[6].String()) {
		t.Fatalf("drop %+v, %v: a pinned block must stay", r, err)
	}
}
