//go:build linux

package vold

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold/ublk"
)

func dirtyOf(m *Mount) []int64 { return m.ls.Load().active.bm.dirtyBlocks() }

// A guest's first fstrim of a fresh mount discards every free extent, most of
// them holes in the base already. Those must not become dirty blocks; a
// discard of real data still must, down to the unit.
func TestPunchSkipsUnitsThatReadZero(t *testing.T) {
	const size = 64 * BlockSize
	ctx := context.Background()
	m := newTestMount(t, size)

	// Data in blocks 3 and 40, and in the first unit of block 7 only, all
	// committed into the base.
	p := bytes.Repeat([]byte{7}, BlockSize)
	for _, b := range []int64{3, 40} {
		if err := m.writeAt(ctx, p, b*BlockSize); err != nil {
			t.Fatal(err)
		}
	}
	if err := m.writeAt(ctx, p[:UnitSize], 7*BlockSize); err != nil {
		t.Fatal(err)
	}
	if _, err := m.switchEpoch(false); err != nil {
		t.Fatal(err)
	}
	commitOldest(t, m)

	// fstrim of everything but block 40 (still in use).
	if err := m.zeroRange(ctx, 0, 40*BlockSize); err != nil {
		t.Fatal(err)
	}
	if err := m.zeroRange(ctx, 41*BlockSize, size-41*BlockSize); err != nil {
		t.Fatal(err)
	}
	if got := dirtyOf(m); len(got) != 2 || got[0] != 3 || got[1] != 7 {
		t.Fatalf("dirty blocks after trimming free space = %v, want [3 7] (the discarded data)", got)
	}
	// Block 7 is a whole block in the base, so every unit of it was zeroed.
	a := m.ls.Load().active
	if a.bm.state(7*unitsPerBlock) != unitZero || a.bm.state(8*unitsPerBlock-1) != unitZero {
		t.Fatal("block 7 not zeroed")
	}

	// Units the active epoch holds: one written with data, one written with
	// zeros, one zeroed already. Only the data unit needs zeroing again.
	if err := m.writeAt(ctx, p[:UnitSize], 20*BlockSize); err != nil {
		t.Fatal(err)
	}
	if err := m.writeAt(ctx, make([]byte, UnitSize), 21*BlockSize); err != nil {
		t.Fatal(err)
	}
	w0 := a.bm.wseqOf(3)
	if err := m.zeroRange(ctx, 0, 40*BlockSize); err != nil {
		t.Fatal(err)
	}
	if a.bm.state(20*unitsPerBlock) != unitZero {
		t.Fatal("a unit holding data was not zeroed")
	}
	if a.bm.wseqOf(3) != w0 {
		t.Fatal("zeroing an already zeroed block bumped its write sequence")
	}

	buf := make([]byte, BlockSize)
	for _, b := range []int64{3, 7, 20, 21} {
		if err := m.readAt(ctx, buf, b*BlockSize); err != nil || !bytes.Equal(buf, make([]byte, BlockSize)) {
			t.Fatalf("block %d not zero after the discard (err %v)", b, err)
		}
	}
	if err := m.readAt(ctx, buf, 40*BlockSize); err != nil || !bytes.Equal(buf, p) {
		t.Fatalf("block 40 changed (err %v)", err)
	}

	// The next commit stores exactly the zeroed blocks, as holes.
	if _, err := m.switchEpoch(false); err != nil {
		t.Fatal(err)
	}
	commitOldest(t, m)
	base := m.ls.Load().base
	for b := int64(0); b < base.NBlocks(); b++ {
		if (b == 40) != !blockAt(t, base, int64(b)).IsZero() {
			t.Fatalf("base block %d sha %x after the commit", b, blockAt(t, base, int64(b)))
		}
	}
}

// A unit zeroed in a frozen epoch reads as zero; one a frozen epoch holds data
// in does not, though the base under it is a hole.
func TestPunchSeesFrozenEpochs(t *testing.T) {
	ctx := context.Background()
	m := newTestMount(t, 8*BlockSize)
	p := bytes.Repeat([]byte{9}, BlockSize)
	if err := m.writeAt(ctx, p, 2*BlockSize); err != nil {
		t.Fatal(err)
	}
	if err := m.zeroRange(ctx, 2*BlockSize, UnitSize); err != nil {
		t.Fatal(err)
	}
	if _, err := m.switchEpoch(false); err != nil {
		t.Fatal(err)
	}
	if err := m.zeroRange(ctx, 2*BlockSize, UnitSize); err != nil {
		t.Fatal(err)
	}
	if got := dirtyOf(m); len(got) != 0 {
		t.Fatalf("zeroing a unit a frozen epoch zeroed dirtied %v", got)
	}
	if err := m.zeroRange(ctx, 2*BlockSize, 2*UnitSize); err != nil {
		t.Fatal(err)
	}
	a := m.ls.Load().active
	if a.bm.state(2*unitsPerBlock) != unitNone || a.bm.state(2*unitsPerBlock+1) != unitZero {
		t.Fatalf("unit states %d %d, want only the data unit zeroed", a.bm.state(2*unitsPerBlock), a.bm.state(2*unitsPerBlock+1))
	}
	buf := make([]byte, 2*UnitSize)
	if err := m.readAt(ctx, buf, 2*BlockSize); err != nil || !bytes.Equal(buf, make([]byte, 2*UnitSize)) {
		t.Fatalf("not zero (err %v)", err)
	}
}

// A crash epoch's journal replay goes in when it is committed, under the
// active epoch, and can write anywhere: until it has run, nothing is taken to
// read as zero, so a zeroed unit stays zero whatever the replay writes. After
// it, units the replay wrote are data and the rest are skipped again.
func TestPunchUnderPendingReplay(t *testing.T) {
	ctx := context.Background()
	m := newTestMount(t, 8*BlockSize)
	if err := m.writeAt(ctx, bytes.Repeat([]byte{1}, UnitSize), 6*BlockSize); err != nil {
		t.Fatal(err)
	}
	crash, err := m.switchEpoch(true)
	if err != nil || crash == nil {
		t.Fatal(crash, err)
	}
	if err := m.zeroRange(ctx, BlockSize, BlockSize); err != nil {
		t.Fatal(err)
	}
	if got := dirtyOf(m); len(got) != 1 || got[0] != 1 {
		t.Fatalf("zeroing over a pending replay dirtied %v, want [1]", got)
	}

	// The replay writes block 1 and the first unit of block 4.
	ls := m.ls.Load()
	pin := &layerSet{frozen: []*epoch{crash}, base: ls.base}
	sc, err := NewScratch(view{ls: pin, br: m}, filepath.Join(t.TempDir(), "replay"), 8*BlockSize)
	if err != nil {
		t.Fatal(err)
	}
	p := bytes.Repeat([]byte{5}, BlockSize)
	for _, w := range []struct{ off, n int64 }{{BlockSize, BlockSize}, {4 * BlockSize, UnitSize}} {
		if err := sc.WriteAt(ctx, p[:w.n], w.off); err != nil {
			t.Fatal(err)
		}
	}
	for _, u := range sc.Units() {
		crash.bm.touch(u / unitsPerBlock)
	}
	crash.replay.Store(sc)

	buf := make([]byte, BlockSize)
	if err := m.readAt(ctx, buf, BlockSize); err != nil || !bytes.Equal(buf, make([]byte, BlockSize)) {
		t.Fatalf("the replay showed through a zeroed block (err %v)", err)
	}
	if err := m.zeroRange(ctx, 4*BlockSize, 2*BlockSize); err != nil {
		t.Fatal(err)
	}
	a := m.ls.Load().active
	if got := dirtyOf(m); len(got) != 2 || got[1] != 4 {
		t.Fatalf("dirty after the replay = %v, want [1 4]", got)
	}
	if a.bm.state(4*unitsPerBlock) != unitZero || a.bm.state(4*unitsPerBlock+1) != unitNone {
		t.Fatal("after the replay only the replayed unit of block 4 needs zeroing")
	}
	if err := m.readAt(ctx, buf, 4*BlockSize); err != nil || !bytes.Equal(buf, make([]byte, BlockSize)) {
		t.Fatalf("block 4 not zero (err %v)", err)
	}
}

// TestTrimFreshForkDirty measures a guest's first fstrim of a fresh fork:
// size PT_TRIM_GIB (default 8) GiB, every 64th block holding data in the base,
// and every free block discarded in 64 MiB requests through the ublk handler.
// Run with -run TrimFreshFork -v PT_TRIM_GIB=100.
func TestTrimFreshForkDirty(t *testing.T) {
	gib := int64(8)
	if s := os.Getenv("PT_TRIM_GIB"); s != "" {
		gib, _ = strconv.ParseInt(s, 10, 64)
	} else if testing.Short() {
		t.Skip("measurement")
	}
	size := gib << 30
	nb := size / BlockSize
	m := newTestMount(t, size)
	q := newFakeQueue(m)
	used := func(b int64) bool { return b%64 == 0 }
	p := bytes.Repeat([]byte{3}, BlockSize)
	for b := int64(0); b < nb; b++ {
		if used(b) {
			if r := q.write(b*BlockSize, p); r != BlockSize {
				t.Fatalf("write %d: %d", b, r)
			}
		}
	}
	if _, err := m.switchEpoch(false); err != nil {
		t.Fatal(err)
	}
	commitOldest(t, m)

	const req = 64 << 20
	t0 := time.Now()
	for b := int64(0); b < nb; b++ {
		if used(b) {
			continue
		}
		e := b
		for e < nb && !used(e) {
			e++
		}
		for off := b * BlockSize; off < e*BlockSize; off += req {
			n := min(int64(req), e*BlockSize-off)
			if r := q.do(ublk.OpWriteZeroes, 0, off, nil, int(n)); r != 0 {
				t.Fatalf("write-zeroes %d+%d: %d", off, n, r)
			}
		}
		b = e
	}
	el := time.Since(t0)
	t.Logf("fresh %d GiB fork (%d blocks, %d in use): fstrim of the free space -> dirty blocks %d in %s",
		gib, nb, nb/64, len(dirtyOf(m)), el.Round(time.Millisecond))
	if len(dirtyOf(m)) != 0 {
		t.Fatalf("trimming free space dirtied %d blocks", len(dirtyOf(m)))
	}
}

// seedSparse seeds a base image from a sparse file, reading only its data.
func seedSparse(t *testing.T, st *memStore, objs *memObjects, id, path string) CommitRef {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	fi, _ := f.Stat()
	img := EmptyImage(fi.Size())
	buf := make([]byte, BlockSize)
	for off := int64(0); off < fi.Size(); {
		d, err := unix.Seek(int(f.Fd()), off, unix.SEEK_DATA)
		if err != nil {
			break
		}
		b := d / BlockSize
		if _, err := f.ReadAt(buf, b*BlockSize); err != nil {
			t.Fatal(err)
		}
		if !isZero(buf) {
			h, _, err := st.Put(context.Background(), "org", buf)
			if err != nil {
				t.Fatal(err)
			}
			imgsha, _ := ParseSha(h)
			setBlock(t, img, int64(b), imgsha)
		}
		off = (b + 1) * BlockSize
	}
	desc, bodies := describeImage(t, img)
	for _, body := range bodies {
		if _, err := objs.PutMap(context.Background(), "org", body); err != nil {
			t.Fatal(err)
		}
	}
	j := desc.Canonical()
	objs.put(id+"/image.json", j)
	return CommitRef{CommitID: id, ImageSha: sum(j).String(), SizeBytes: fi.Size()}
}

// TestTrimRealHostMount measures fstrim on the host kernel: a PT_TRIM_GIB
// (default 8) GiB ext4 volume on a real ublk device, 256 MiB of files written
// and committed, then reopened at that commit (a fresh fork) and trimmed. It
// reports the blocks the trim left dirty. Root, ublk_drv and mkfs.ext4:
// PT_VOL_REPLICA_REAL=1.
func TestTrimRealHostMount(t *testing.T) {
	if os.Getenv("PT_VOL_REPLICA_REAL") != "1" {
		t.Skip("PT_VOL_REPLICA_REAL=1 runs it (root, ublk_drv, mkfs.ext4)")
	}
	gib := int64(8)
	if s := os.Getenv("PT_TRIM_GIB"); s != "" {
		gib, _ = strconv.ParseInt(s, 10, 64)
	}
	root := t.TempDir()
	t.Cleanup(func() { _ = unix.Unmount(filepath.Join(root, "mnt"), unix.MNT_DETACH) })
	img := filepath.Join(root, "fs.img")
	if err := os.WriteFile(img, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(img, gib<<30); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("mkfs.ext4", "-q", "-F", "-b", "4096", "-E", "lazy_itable_init=0,lazy_journal_init=0,nodiscard", img).CombinedOutput(); err != nil {
		t.Fatalf("mkfs: %v %s", err, out)
	}
	st, objs, cp := &memStore{m: map[string][]byte{}}, &memObjects{m: map[string][]byte{}}, newFastCP()
	base := seedSparse(t, st, objs, "vc_base", img)
	d, err := New(Config{DataDir: filepath.Join(root, "vol"), L1Dir: filepath.Join(root, "l1"), Store: st, Objects: objs, CP: cp,
		Index: fakeIndex{pageBytes: 64}})
	if err != nil {
		t.Fatal(err)
	}
	defer d.cancel()
	if err := d.EnableReplicas(ReplicaConfig{Dir: filepath.Join(root, "replicas"), MntRoot: filepath.Join(root, "mnt")}); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	spec := ReplicaSpec{ReplicaID: "vr_trim", VolumeID: "vol_trim", OrgID: "org", Epoch: 1, Commit: base, BaseCommitID: base.CommitID}
	ri, err := d.OpenReplica(ctx, spec)
	if err != nil {
		t.Fatal(err)
	}
	body := make([]byte, 16<<20)
	for i := range body {
		body[i] = byte(i * 31)
	}
	for i := 0; i < 16; i++ {
		body[0] = byte(i)
		if err := os.WriteFile(filepath.Join(ri.Mountpoint, fmt.Sprintf("f%d", i)), body, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	res, err := d.CloseReplica(ctx, ReplicaCloseReq{ReplicaID: "vr_trim", Epoch: 1, Commit: true})
	if err != nil || res.Commit == nil || res.Commit.Ref == nil {
		t.Fatalf("close: %+v %v", res, err)
	}
	spec.Epoch, spec.Commit, spec.BaseCommitID = 2, *res.Commit.Ref, res.Commit.Ref.CommitID
	ri, err = d.OpenReplica(ctx, spec)
	if err != nil {
		t.Fatal(err)
	}
	m, _ := d.GetGen("vr_trim", 2)
	// No background commit: what the trim dirtied stays in the active epoch.
	m.stopLoop()
	before := len(m.ls.Load().active.bm.dirtyBlocks())
	t0 := time.Now()
	out, err := exec.Command("fstrim", "-v", ri.Mountpoint).CombinedOutput()
	if err != nil {
		t.Fatalf("fstrim: %v %s", err, out)
	}
	el := time.Since(t0)
	after := len(m.ls.Load().active.bm.dirtyBlocks())
	t.Logf("fresh %d GiB fork (%d blocks): %s -> dirty blocks %d before the trim, %d after, in %s",
		gib, (gib<<30)/BlockSize, strings.TrimSpace(string(out)), before, after, el.Round(time.Millisecond))
	if _, err := d.CloseReplica(ctx, ReplicaCloseReq{ReplicaID: "vr_trim", Epoch: 2, Commit: false}); err != nil {
		t.Fatal(err)
	}
}
