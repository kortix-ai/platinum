package vold

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

// growTo appends holes, re-encodes only the last segment of the old size
// when the old size ended inside it, and never shrinks.
func TestImageGrowToKeepsBlocksAndReencodesThePartialSegment(t *testing.T) {
	m := EmptyImage(3 * BlockSize)
	m.Set(1, sum([]byte("block one")))
	d0, _, err := m.Describe(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if d0.Segments[0] == nil {
		t.Fatal("a non-zero segment was not encoded")
	}
	if !m.growTo(SegmentBlocks*BlockSize + 5*BlockSize) {
		t.Fatal("growTo reported no growth")
	}
	if m.growTo(BlockSize) || m.growTo(m.SizeBytes) {
		t.Fatal("growTo shrank or regrew to the same size")
	}
	if m.NBlocks() != SegmentBlocks+5 || m.at(1) != sum([]byte("block one")) {
		t.Fatalf("grown map: %d blocks, block 1 %v", m.NBlocks(), m.at(1))
	}
	d1, bodies, err := m.Describe(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if d1.SizeBytes != m.SizeBytes || len(d1.Segments) != 2 {
		t.Fatalf("grown descriptor: size %d, %d segments", d1.SizeBytes, len(d1.Segments))
	}
	if d1.Segments[1] != nil {
		t.Fatal("the new all-hole segment was stored")
	}
	body, ok := bodies[0]
	if !ok || d1.Segments[0] == nil || *d1.Segments[0] == *d0.Segments[0] {
		t.Fatal("the old partial segment was reused at its old length")
	}
	shas, err := DecodeSegment(body)
	if err != nil || len(shas) != SegmentBlocks || shas[1] != m.at(1) {
		t.Fatalf("re-encoded segment: %d blocks, err %v", len(shas), err)
	}
	if _, err := ParseImageDesc(d1.Canonical()); err != nil {
		t.Fatal(err)
	}
}

// A root disk opened with DeviceBytes boots on a device of that size: its
// base, its first epoch and the state all agree, a write past the old size
// lands, and a reload from disk (a vold restart) keeps the size.
func TestRootMountOpensAtItsDeviceSize(t *testing.T) {
	m0, _, _ := newFastMount(t, BlockSize, false)
	d := m0.d
	img := EmptyImage(4 * BlockSize)
	img.Set(0, sum([]byte("superblock")))
	desc, bodies, err := img.Describe(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	for _, b := range bodies {
		if err := os.WriteFile(filepath.Join(d.cfg.DataDir, "maps", sum(b).String()), b, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	raw := desc.Canonical()
	imageSha := sum(raw).String()
	if err := os.WriteFile(filepath.Join(d.cfg.DataDir, "images", imageSha), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	ref := CommitRef{CommitID: "vc_seed", ImageSha: imageSha, IndexSha: imageSha, SizeBytes: desc.SizeBytes}
	spec := MountSpec{VolMount: VolMount{MountID: "vm_root", VolumeID: "vol_fast", OrgID: "org", MountPath: "/", Generation: 1,
		Commit: ref, Root: true, DeviceBytes: 16 * BlockSize}, SandboxID: "sbx_root"}
	dir := filepath.Join(d.cfg.DataDir, "rootmount")
	m, err := d.create(context.Background(), dir, spec)
	if err != nil {
		t.Fatal(err)
	}
	ls := m.ls.Load()
	if ls.base.SizeBytes != 16*BlockSize || m.st.DeviceBytes != 16*BlockSize {
		t.Fatalf("base %d, state %d: want %d", ls.base.SizeBytes, m.st.DeviceBytes, 16*BlockSize)
	}
	if blockAt(t, ls.base, 0) != img.at(0) {
		t.Fatal("the grown base lost the image's blocks")
	}
	if ls.active.bm.nBlocks != 16 {
		t.Fatalf("first epoch sized for %d blocks, want 16", ls.active.bm.nBlocks)
	}
	if err := m.writeAt(context.Background(), []byte("past the old end"), 10*BlockSize); err != nil {
		t.Fatalf("write past the image's old size: %v", err)
	}
	cp := d.cfg.CP.(*fastCP)
	if _, err := m.commitEpoch(context.Background(), takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
	if n := len(cp.reqs); n != 1 || cp.reqs[0].SizeBytes != 16*BlockSize {
		t.Fatalf("commits %+v: want one of the grown size", cp.reqs)
	}
	m.closeFiles()
	re, err := d.load(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer re.closeFiles()
	if got := re.ls.Load().base.SizeBytes; got != 16*BlockSize {
		t.Fatalf("reloaded base %d, want %d", got, 16*BlockSize)
	}
	buf := make([]byte, len("past the old end"))
	if err := re.readAt(context.Background(), buf, 10*BlockSize); err != nil || string(buf) != "past the old end" {
		t.Fatalf("read back %q, %v", buf, err)
	}
}

// Not a root disk, or a device no bigger than the image: opened at the
// image's own size, as before.
func TestDeviceBytesOnlyGrowsARootDisk(t *testing.T) {
	m0, _, _ := newFastMount(t, BlockSize, false)
	d := m0.d
	img := EmptyImage(4 * BlockSize)
	desc, _, err := img.Describe(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	raw := desc.Canonical()
	imageSha := sum(raw).String()
	if err := os.WriteFile(filepath.Join(d.cfg.DataDir, "images", imageSha), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	ref := CommitRef{CommitID: "vc_seed", ImageSha: imageSha, IndexSha: imageSha, SizeBytes: desc.SizeBytes}
	for i, vm := range []VolMount{
		{MountID: "vm_a", VolumeID: "vol_fast", OrgID: "org", MountPath: "/data", Generation: 1, Commit: ref, DeviceBytes: 16 * BlockSize},
		{MountID: "vm_b", VolumeID: "vol_fast", OrgID: "org", MountPath: "/", Generation: 1, Commit: ref, Root: true, DeviceBytes: 2 * BlockSize},
	} {
		m, err := d.create(context.Background(), filepath.Join(d.cfg.DataDir, vm.MountID), MountSpec{VolMount: vm})
		if err != nil {
			t.Fatal(err)
		}
		if got := m.ls.Load().base.SizeBytes; got != 4*BlockSize || m.st.DeviceBytes != 0 {
			t.Fatalf("case %d: base %d, state %d: want the image's own size", i, got, m.st.DeviceBytes)
		}
		m.closeFiles()
	}
}

// blockAt reads block blk of m, loading its segment if it is stored.
func blockAt(t testing.TB, m *ImageMap, blk int64) Sha {
	t.Helper()
	s, err := m.Get(context.Background(), blk)
	if err != nil {
		t.Fatalf("map block %d: %v", blk, err)
	}
	return s
}

// blocksOf is every block of m, loading its stored segments.
func blocksOf(t testing.TB, m *ImageMap) []Sha {
	t.Helper()
	out := make([]Sha, m.NBlocks())
	for i := range out {
		out[i] = blockAt(t, m, int64(i))
	}
	return out
}

// setBlock sets block blk of m, owning its segment first.
func setBlock(t testing.TB, m *ImageMap, blk int64, sha Sha) {
	t.Helper()
	if err := m.Own(context.Background(), []int64{blk}); err != nil {
		t.Fatalf("map block %d: %v", blk, err)
	}
	m.Set(blk, sha)
}

// describeImage is m's descriptor and the bodies of the segments it encodes.
func describeImage(t testing.TB, m *ImageMap) (*ImageDesc, map[int][]byte) {
	t.Helper()
	d, bodies, err := m.Describe(context.Background())
	if err != nil {
		t.Fatalf("describe: %v", err)
	}
	return d, bodies
}

// allBlocks is blocksOf for a helper without a testing.TB: a failed load
// panics.
func allBlocks(m *ImageMap) []Sha {
	out := make([]Sha, m.NBlocks())
	for i := range out {
		s, err := m.Get(context.Background(), int64(i))
		if err != nil {
			panic(fmt.Sprintf("map block %d: %v", i, err))
		}
		out[i] = s
	}
	return out
}
