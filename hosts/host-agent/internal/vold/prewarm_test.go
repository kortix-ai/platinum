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
// The inode table has two directories: one whose extent maps block 7, one
// whose extent tree has its leaf in block 11, mapping block 6. A regular
// file maps block 8.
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
	it := blocks[3]
	le16 := func(b []byte, o int, v uint16) { binary.LittleEndian.PutUint16(b[o:], v) }
	le32 := func(b []byte, o int, v uint32) { binary.LittleEndian.PutUint32(b[o:], v) }
	inode := func(k int, mode uint16) []byte {
		ino := it[256*k:]
		le16(ino, 0x0, mode)
		le16(ino, 0x1A, 2)
		le32(ino, 0x20, ext4InodeExtents)
		return ino[0x28:]
	}
	extHdr := func(n []byte, depth uint16) {
		le16(n, 0, ext4ExtentMagic)
		le16(n, 2, 1)
		le16(n, 4, 4)
		le16(n, 6, depth)
	}
	leaf := func(n []byte, fsBlock uint32, cnt uint16) {
		extHdr(n, 0)
		le16(n, 12+4, cnt)
		le32(n, 12+8, fsBlock)
	}
	leaf(inode(1, 0x41ED), 7*BlockSize/fsBS, 2) // a directory in block 7
	idx := inode(2, 0x41ED)                     // a directory with a tree
	extHdr(idx, 1)
	le32(idx, 12+4, 11*BlockSize/fsBS)    // its leaf node: block 11
	leaf(blocks[11], 6*BlockSize/fsBS, 1) // mapping block 6
	leaf(inode(3, 0x81A4), 8*BlockSize/fsBS, 1)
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
	g, err := readExt4Geom(func(off int64, p []byte) error { return d.readImage(context.Background(), req, m, off, p) }, m.SizeBytes)
	if err != nil {
		t.Fatal(err)
	}
	dirs, err := g.dirBlocks(context.Background(), func(off int64, p []byte) error { return d.readImage(context.Background(), req, m, off, p) }, 4)
	if err != nil {
		t.Fatal(err)
	}
	// The two directories' blocks and the tree's leaf; not the file's block 8.
	if want := []int64{6, 7, 11}; len(dirs) != len(want) || dirs[0] != 6 || dirs[1] != 7 || dirs[2] != 11 {
		t.Fatalf("directory blocks %v, want %v", dirs, want)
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
		if r.Blocks != 7 || r.MetaBlocks != 3 || r.DirBlocks != 3 || r.MetaMs < 0 || r.DirMs < r.MetaMs || r.Failed != 0 || r.Skipped != 0 || r.Fetched+r.Local != 7 {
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
	// readImage pulled block 0 in to read the superblock and the directory
	// scan block 11 (the tree's leaf); the budget covers 3 of the others:
	// the tables, the bitmaps and one directory block. The metadata is all
	// local, the directories are not.
	if r.Local != 2 || r.Fetched != 3 || r.Skipped != 2 || r.MetaMs < 0 || r.DirMs != -1 {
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

// A boot trace's blocks past its boot set are skipped, at once and all of
// them, when a read on the host waits on a fetch: the prewarm returns as
// soon as the boot set is in, and gives back its slot. With no read
// waiting they are fetched.
func TestPrewarmTraceTailSkipsWhileAReadWaits(t *testing.T) {
	d, _, ref := prewarmFixture(t)
	m, _, err := d.loadImage(context.Background(), "org", "vol_1", ref)
	if err != nil {
		t.Fatal(err)
	}
	var blks []int64
	seen := map[Sha]bool{}
	for i, s := range m.Blocks {
		if !s.IsZero() && !seen[s] {
			seen[s] = true
			blks = append(blks, int64(i))
		}
	}
	if len(blks) < 4 {
		t.Fatalf("fixture has %d distinct blocks", len(blks))
	}
	in := func(b int64) bool { return d.l1.Has("org", m.Blocks[b].String()) }
	req := PrewarmReq{OrgID: "org", VolumeID: "vol_1", Commit: ref, Blocks: blks, BootBlocks: 2}
	d.l1.Waiting.Store(1)
	r, err := d.Prewarm(context.Background(), req)
	if err != nil || r.Fetched+r.Local != 2 || r.Skipped != len(blks)-2 {
		t.Fatalf("with a read waiting: %+v, %v; want the 2 boot blocks and %d skipped", r, err, len(blks)-2)
	}
	for _, b := range blks[2:] {
		if in(b) {
			t.Fatalf("tail block %d fetched while a read waited", b)
		}
	}
	d.l1.Waiting.Store(0)
	r, err = d.Prewarm(context.Background(), req)
	if err != nil || r.Skipped != 0 || r.Fetched != len(blks)-2 {
		t.Fatalf("with no read waiting: %+v, %v", r, err)
	}
	for _, b := range blks {
		if !in(b) {
			t.Fatalf("block %d not fetched", b)
		}
	}
}
