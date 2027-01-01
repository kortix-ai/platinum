//go:build linux

package vold

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// hugeBlocks is a 10 PiB class volume's image, in 1 MiB blocks.
const hugeBlocks = int64(10<<50) / BlockSize

// bmOp is one setWritten (zero false) or setZero of units [u0, u1).
type bmOp struct {
	u0, u1 int64
	zero   bool
}

// bmOps is a few GiB of writes over an image of nBlocks: one long run, a
// scatter of small writes and zeroes across the whole image (a guest's
// metadata), a zero over part of the run, and the image's last unit.
func bmOps(nBlocks int64, seed int64) []bmOp {
	r := rand.New(rand.NewSource(seed))
	n := nBlocks * unitsPerBlock
	runAt := n / 3
	ops := []bmOp{{runAt, runAt + 4<<30/UnitSize, false}} // 4 GiB
	for i := 0; i < 3000; i++ {
		u := r.Int63n(n - 64)
		ops = append(ops, bmOp{u, u + 1 + r.Int63n(16), r.Intn(5) == 0})
	}
	ops = append(ops, bmOp{runAt + 1000, runAt + 1000 + 64<<20/UnitSize, true}, bmOp{n - 1, n, false})
	return ops
}

func applyOps(t testing.TB, b *epochBitmap, ops []bmOp) {
	t.Helper()
	for _, o := range ops {
		var err error
		if o.zero {
			err = b.setZero(o.u0, o.u1)
		} else {
			err = b.setWritten(o.u0, o.u1)
		}
		if err != nil {
			t.Fatal(err)
		}
	}
}

// modelOf is what ops leave: the set units as merged byte extents, the
// dirty blocks, the number of set units, and a state for a unit (the last
// op over it decides).
func modelOf(ops []bmOp) (ext []Extent, blocks []int64, units int64, state func(int64) int) {
	iv := make([][2]int64, 0, len(ops))
	for _, o := range ops {
		iv = append(iv, [2]int64{o.u0, o.u1})
	}
	sort.Slice(iv, func(i, j int) bool { return iv[i][0] < iv[j][0] })
	var merged [][2]int64
	for _, x := range iv {
		if n := len(merged); n > 0 && x[0] <= merged[n-1][1] {
			merged[n-1][1] = max(merged[n-1][1], x[1])
			continue
		}
		merged = append(merged, x)
	}
	for _, x := range merged {
		units += x[1] - x[0]
		ext = append(ext, Extent{Off: x[0] * UnitSize, Len: (x[1] - x[0]) * UnitSize})
		for blk := x[0] / unitsPerBlock; blk <= (x[1]-1)/unitsPerBlock; blk++ {
			if len(blocks) == 0 || blocks[len(blocks)-1] != blk {
				blocks = append(blocks, blk)
			}
		}
	}
	state = func(u int64) int {
		for i := len(ops) - 1; i >= 0; i-- {
			if o := ops[i]; u >= o.u0 && u < o.u1 {
				if o.zero {
					return unitZero
				}
				return unitWritten
			}
		}
		return unitNone
	}
	return
}

// probes are the units where ops can differ: each op's edges and their
// neighbours.
func probes(ops []bmOp, nUnits int64) []int64 {
	var out []int64
	for _, o := range ops {
		for _, u := range []int64{o.u0 - 1, o.u0, o.u0 + 1, o.u1 - 1, o.u1} {
			if u >= 0 && u < nUnits {
				out = append(out, u)
			}
		}
	}
	return out
}

func checkAgainstModel(t *testing.T, what string, b *epochBitmap, ops []bmOp) {
	t.Helper()
	ext, blocks, units, state := modelOf(ops)
	if got := b.dirtyBlocks(); !slices.Equal(got, blocks) {
		t.Fatalf("%s: %d dirty blocks, want %d", what, len(got), len(blocks))
	}
	if got := b.dirtyExtents(); !slices.Equal(got, ext) {
		t.Fatalf("%s: %d dirty extents, want %d", what, len(got), len(ext))
	}
	if got := b.setUnits.Load(); got != units {
		t.Fatalf("%s: %d set units, want %d", what, got, units)
	}
	for _, u := range probes(ops, b.nUnits) {
		if got, want := b.state(u), state(u); got != want {
			t.Fatalf("%s: unit %d state %d, want %d", what, u, got, want)
		}
	}
}

// A 10 PiB class volume's epoch bitmap costs its header and directory and a
// page per 64 MiB a write touched: megabytes for a few GiB written, where the
// dense layout allocated 650 GiB at open and filled the host disk. Its dirty
// set (blocks, extents, unit states, count) is exactly what was written,
// before and after a reopen.
func TestHugeClassBitmapCostsWhatIsWritten(t *testing.T) {
	path := filepath.Join(t.TempDir(), "epoch-1.bitmap")
	b, err := openBitmap(path, hugeBlocks)
	if err != nil {
		t.Fatal(err)
	}
	if b.dense {
		t.Fatal("a 10 PiB class image got the dense layout")
	}
	_, _, _, dense := bitmapLayout(hugeBlocks)
	_, dirBytes, _ := leafLayout(hugeBlocks)
	atOpen := allocatedBytes(t, path)
	ops := bmOps(hugeBlocks, 1)
	t0 := time.Now()
	applyOps(t, b, ops)
	took := time.Since(t0)
	after := allocatedBytes(t, path)
	_, blocks, units, _ := modelOf(ops)
	leaves := map[int64]bool{}
	for _, blk := range blocks {
		leaves[blk/leafBlocks] = true
	}
	want := dirBytes + int64(len(leaves))*leafBytes
	t.Logf("10 PiB class: dense layout %d bytes (%.1f GiB) allocated at open; leaf layout %d bytes (%.1f MiB) at open, %d bytes (%.1f MiB) after %d MiB written in %d leaves (%s)",
		dense, float64(dense)/(1<<30), atOpen, float64(atOpen)/(1<<20), after, float64(after)/(1<<20), units*UnitSize>>20, len(leaves), took.Round(time.Millisecond))
	if atOpen > dirBytes+64<<10 {
		t.Fatalf("allocated %d bytes at open, want the header and directory (%d)", atOpen, dirBytes)
	}
	if after > want+256<<10 || after > 64<<20 {
		t.Fatalf("allocated %d bytes after the writes, want about %d (header, directory, %d leaves)", after, want, len(leaves))
	}
	checkAgainstModel(t, "open", b, ops)
	b.close()
	b, err = openBitmap(path, hugeBlocks)
	if err != nil {
		t.Fatal(err)
	}
	defer b.close()
	checkAgainstModel(t, "reopened", b, ops)
}

// The two layouts track the same writes identically: dirty blocks, extents,
// counts and every unit's state, fresh and after a reopen. A commit reads the
// epoch through exactly these, so it composes the same image from either.
func TestLeafAndDenseBitmapsAgree(t *testing.T) {
	const nBlocks = int64(512<<30) / BlockSize // dense: 32.5 MiB, under denseMaxBytes
	dir := t.TempDir()
	ops := bmOps(nBlocks, 2)
	open := func(name string, leaves bool) *epochBitmap {
		b, err := openBitmapAs(filepath.Join(dir, name), nBlocks, leaves)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	d, l := open("dense", false), open("leaf", true)
	if !d.dense || l.dense {
		t.Fatalf("layouts dense=%v leaf-dense=%v", d.dense, l.dense)
	}
	applyOps(t, d, ops)
	applyOps(t, l, ops)
	cmp := func(what string) {
		if !slices.Equal(d.dirtyBlocks(), l.dirtyBlocks()) || !slices.Equal(d.dirtyExtents(), l.dirtyExtents()) || d.setUnits.Load() != l.setUnits.Load() {
			t.Fatalf("%s: the layouts disagree on the dirty set", what)
		}
		for _, u := range probes(ops, d.nUnits) {
			if d.state(u) != l.state(u) {
				t.Fatalf("%s: unit %d: dense %d, leaf %d", what, u, d.state(u), l.state(u))
			}
		}
		checkAgainstModel(t, what, l, ops)
	}
	cmp("fresh")
	d.close()
	l.close()
	d, l = open("dense", false), open("leaf", true)
	defer d.close()
	defer l.close()
	cmp("reopened")
}

// The image sizes a new bitmap asked for in the dense layout keeps (up to
// the 1024 GiB class), and the first one past it, which gets the leaf layout.
func TestDenseLayoutOnlyUpToItsBound(t *testing.T) {
	dir := t.TempDir()
	for _, c := range []struct {
		gib   int64
		dense bool
	}{{1, true}, {1024, true}, {1025, false}, {10 << 20, false}} {
		b, err := openBitmapAs(filepath.Join(dir, fmt.Sprint(c.gib)), c.gib<<10, false)
		if err != nil {
			t.Fatal(err)
		}
		if b.dense != c.dense {
			t.Fatalf("%d GiB image: dense=%v, want %v", c.gib, b.dense, c.dense)
		}
		b.close()
	}
}

// Where the leaf layout can not be used (pages other than 4 KiB), an image
// past the dense bound is refused at open, not allocated: nothing is left.
func TestHugeClassRefusedWithoutLeafPages(t *testing.T) {
	defer func(ok bool) { leafPageOK = ok }(leafPageOK)
	leafPageOK = false
	path := filepath.Join(t.TempDir(), "epoch-1.bitmap")
	_, err := openBitmap(path, hugeBlocks)
	if err == nil || !strings.Contains(err.Error(), "size class is refused") {
		t.Fatalf("open: %v", err)
	}
	if _, serr := os.Stat(path); !errors.Is(serr, os.ErrNotExist) {
		t.Fatalf("a refused open left %s: %v", path, serr)
	}
}

// fakeDisk is the epochs' filesystem as fakeEpochDisk set it: how often it
// was read, and its free bytes, which a test changes with avail.Store while
// a commit loop reads them.
type fakeDisk struct{ calls, avail atomic.Int64 }

// fakeEpochDisk makes the epochs' filesystem total bytes with avail free.
// The hook is set once, before any loop reads it: a test that frees space
// stores a new avail rather than calling this again.
func fakeEpochDisk(t *testing.T, total, avail int64) *fakeDisk {
	t.Helper()
	fd := &fakeDisk{}
	fd.avail.Store(avail)
	old := statEpochDisk
	statEpochDisk = func(string) (int64, int64, error) {
		fd.calls.Add(1)
		return total, fd.avail.Load(), nil
	}
	t.Cleanup(func() { statEpochDisk = old })
	return fd
}

// An open (here of a dense file, the larger allocation) that would leave the
// disk under its reserve is refused before
// anything is allocated, and leaves no file; so does one that fails its
// allocation on a disk that really is full. A file such an open left
// behind with no header (an older vold's) is started over, not refused.
func TestEpochBitmapRefusedPastTheReserve(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "epoch-2.bitmap")
	const nBlocks = 2048
	_, _, _, total := bitmapLayout(nBlocks)
	fakeEpochDisk(t, 100<<30, 5<<30+total-1) // one byte short of the 5% reserve
	if _, err := openBitmapAs(path, nBlocks, false); !hostDiskFull(err) {
		t.Fatalf("open past the reserve: %v", err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("a refused open left its file: %v", err)
	}
	fakeEpochDisk(t, 100<<30, 5<<30+total)
	b, err := openBitmapAs(path, nBlocks, false)
	if err != nil {
		t.Fatal(err)
	}
	b.close()

	// A dense file an operator punched holes in is allocated again only
	// when the disk holds it; refused, its holes stay holes.
	f, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := unix.Fallocate(int(f.Fd()), unix.FALLOC_FL_PUNCH_HOLE|unix.FALLOC_FL_KEEP_SIZE, 8192, total-8192); err != nil {
		t.Fatal(err)
	}
	f.Close()
	punched := allocatedBytes(t, path)
	fakeEpochDisk(t, 100<<30, 5<<30)
	if _, err := openBitmapAs(path, nBlocks, false); !hostDiskFull(err) {
		t.Fatalf("reopen of a punched file past the reserve: %v", err)
	}
	if a := allocatedBytes(t, path); a != punched {
		t.Fatalf("a refused reopen allocated %d bytes (was %d)", a, punched)
	}

	// A headerless leftover (allocated, never written) opens as new.
	left := filepath.Join(dir, "epoch-3.bitmap")
	lf, err := os.Create(left)
	if err != nil {
		t.Fatal(err)
	}
	if err := unix.Fallocate(int(lf.Fd()), 0, 0, 8<<20); err != nil {
		t.Fatal(err)
	}
	lf.Close()
	fakeEpochDisk(t, 100<<30, 50<<30)
	b, err = openBitmapAs(left, nBlocks, false)
	if err != nil {
		t.Fatalf("open of a headerless leftover: %v", err)
	}
	if a := allocatedBytes(t, left); a > total+64<<10 {
		t.Fatalf("the leftover kept its allocation: %d bytes, the bitmap is %d", a, total)
	}
	b.close()
}

func diskAvail(t *testing.T, dir string) int64 {
	t.Helper()
	_, avail, err := statfsDisk(dir)
	if err != nil {
		t.Fatal(err)
	}
	return avail
}

// On a real small filesystem: an epoch bitmap that does not fit with the
// reserve is refused at once and allocates nothing, however many times it is
// tried (a retry loop can not fill the disk); a 10 PiB class one fits in
// a few tens of MiB. Needs root to mount tmpfs.
func TestEpochBitmapOnASmallDisk(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root to mount a tmpfs")
	}
	old := statEpochDisk
	statEpochDisk = statfsDisk
	t.Cleanup(func() { statEpochDisk = old })
	dir := t.TempDir()
	if err := unix.Mount("tmpfs", dir, "tmpfs", 0, "size=32m"); err != nil {
		t.Skipf("mount tmpfs: %v", err)
	}
	defer unix.Unmount(dir, unix.MNT_DETACH)
	free := diskAvail(t, dir)
	path := filepath.Join(dir, "epoch-2.bitmap")
	const nBlocks = int64(480<<30) / BlockSize // dense: 30.5 MiB of the 32
	t0 := time.Now()
	for i := 0; i < 200; i++ {
		if _, err := openBitmapAs(path, nBlocks, false); !hostDiskFull(err) {
			t.Fatalf("try %d: %v", i, err)
		}
	}
	took := time.Since(t0)
	if got := diskAvail(t, dir); got != free {
		t.Fatalf("200 refused opens took %d bytes of the disk", free-got)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("a refused open left its file: %v", err)
	}
	t.Logf("200 refused opens on a full disk: %s, 0 bytes allocated", took.Round(time.Millisecond))
	// The 10 PiB class directory is 20 MiB: it does not fit here with the
	// reserve either (32 MiB - 1.6 MiB reserve, but a 30 MiB file is not
	// there), so first take most of the disk away, then give it back.
	hog := filepath.Join(dir, "hog")
	hf, _ := os.Create(hog)
	if err := unix.Fallocate(int(hf.Fd()), 0, 0, 16<<20); err != nil {
		t.Fatal(err)
	}
	hf.Close()
	huge := filepath.Join(dir, "epoch-3.bitmap")
	if _, err := openBitmap(huge, hugeBlocks); !hostDiskFull(err) {
		t.Fatalf("10 PiB class open with 16 MiB free: %v", err)
	}
	os.Remove(hog)
	b, err := openBitmap(huge, hugeBlocks)
	if err != nil {
		t.Fatal(err)
	}
	defer b.close()
	if err := b.setWritten(0, 256); err != nil {
		t.Fatal(err)
	}
	t.Logf("10 PiB class bitmap on a 32 MiB disk: %d bytes allocated", allocatedBytes(t, huge))
}

// A mount whose next epoch the host disk can not hold: each try is refused
// before it allocates, retried at a backoff that grows (not every second),
// alerted once and reported degraded with its code; its writes stay in the
// open epoch, and the first try after space is freed lands and clears it.
func TestFullHostDiskDegradesWithoutARetryStorm(t *testing.T) {
	m, _, _ := newFastMount(t, 4*BlockSize, false)
	cp := &stateCP{fastCP: *newFastCP()}
	m.d.cfg.CP = cp
	m.d.cfg.Guest = &fakeGuest{caps: []string{GuestCap}}
	m.st.Policy.BackgroundMs = 20
	m.d.mounts[m.key()] = m
	var mu sync.Mutex
	alerts := map[string]int{}
	m.d.cfg.Alert = func(_ error, tags map[string]string) {
		mu.Lock()
		alerts[tags["where"]]++
		mu.Unlock()
	}
	oldMin, oldMax := diskFullBackoffMin, diskFullBackoffMax
	diskFullBackoffMin, diskFullBackoffMax = 40*time.Millisecond, 160*time.Millisecond
	t.Cleanup(func() { diskFullBackoffMin, diskFullBackoffMax = oldMin, oldMax })
	disk := fakeEpochDisk(t, 100<<30, 1<<30)
	// Runs before the hook is restored, so the loop never reads it mid-swap.
	t.Cleanup(func() { stopLoopForCleanup(t, m) })
	if err := m.writeAt(context.Background(), []byte("kept in the open epoch"), 3*UnitSize); err != nil {
		t.Fatal(err)
	}
	m.startLoop()
	time.Sleep(1500 * time.Millisecond)
	n := disk.calls.Load()
	// 40, 80, then every 160 ms: about 10 tries in 1.5 s. Every 25 ms (the
	// flush pace) would be 60; the old 1 s..30 s schedule a handful, each
	// allocating the whole file.
	if n == 0 || n > 15 {
		t.Fatalf("%d tries to open the next epoch in 1.5 s", n)
	}
	if !m.diskFull.Load() {
		t.Fatal("the mount does not read degraded")
	}
	mu.Lock()
	a := alerts["vold.mount_host_disk_full"]
	mu.Unlock()
	if a != 1 {
		t.Fatalf("%d host disk full alerts, want 1", a)
	}
	if _, err := os.Stat(filepath.Join(m.dir, "epoch-2.bitmap")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("a refused epoch left its bitmap: %v", err)
	}
	reports := cp.wait(t, 1)
	if r := reports[len(reports)-1]; r.Code != HostDiskFullCode || !strings.Contains(r.Error, "degraded") {
		t.Fatalf("report %+v, want code %s", r, HostDiskFullCode)
	}
	if m.ls.Load().active.bm.empty() {
		t.Fatal("the open epoch lost the guest's write")
	}
	disk.avail.Store(50 << 30)
	deadline := time.Now().Add(5 * time.Second)
	for m.diskFull.Load() || !m.ls.Load().active.bm.empty() {
		if time.Now().After(deadline) {
			t.Fatalf("no commit landed once space was freed (degraded=%v)", m.diskFull.Load())
		}
		time.Sleep(20 * time.Millisecond)
	}
	deadline = time.Now().Add(3 * time.Second)
	for {
		cp.rmu.Lock()
		last := cp.got[len(cp.got)-1]
		cp.rmu.Unlock()
		if last.Code == "" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the last report still says %s after the commit landed", last.Code)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// A discard drops a closed generation's unsaved writes and its files; an
// attached one is refused; one the daemon never loaded (its recovery
// failed) is removed from the disk; a missing one is not found.
func TestDiscardMount(t *testing.T) {
	ctx := context.Background()
	m, _, _ := newFastMount(t, 4*BlockSize, false)
	d := m.d
	dir := d.mountDir(m.st.MountID, m.st.Generation)
	if err := os.MkdirAll(filepath.Dir(dir), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(m.dir, dir); err != nil {
		t.Fatal(err)
	}
	m.dir = dir
	d.mounts[m.key()] = m
	if err := m.writeAt(ctx, make([]byte, 3*UnitSize), 0); err != nil {
		t.Fatal(err)
	}
	if _, err := d.Discard(ctx, m.st.MountID, m.st.Generation, "test"); !errors.Is(err, ErrMountAttached) {
		t.Fatalf("discard of an attached mount: %v", err)
	}
	m.closed.Store(true)
	res, err := d.Discard(ctx, m.st.MountID, m.st.Generation, "test")
	if err != nil {
		t.Fatal(err)
	}
	if !res.Found || !res.Loaded || res.DroppedBytes != 3*UnitSize || res.DroppedBlocks != 1 {
		t.Fatalf("discard result %+v", res)
	}
	if _, ok := d.GetGen(m.st.MountID, m.st.Generation); ok {
		t.Fatal("the discarded mount is still registered")
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		if _, err := os.Stat(dir); errors.Is(err, os.ErrNotExist) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the discarded generation's directory is still there")
		}
		time.Sleep(10 * time.Millisecond)
	}

	// A generation whose recovery failed: on disk, never registered.
	lost := d.mountDir("vm_lost", 3)
	if err := os.MkdirAll(lost, 0o700); err != nil {
		t.Fatal(err)
	}
	st, _ := json.Marshal(mountState{MountID: "vm_lost", Generation: 3, DevID: -1, LastCommitID: "vc_last"})
	os.WriteFile(filepath.Join(lost, "state.json"), st, 0o600)
	os.WriteFile(filepath.Join(lost, "epoch-1.ovl"), make([]byte, 64<<10), 0o600)
	res, err = d.Discard(ctx, "vm_lost", 3, "test")
	if err != nil {
		t.Fatal(err)
	}
	if !res.Found || res.Loaded || res.DroppedBytes < 64<<10 || res.LastCommitID != "vc_last" {
		t.Fatalf("discard of an unloaded generation: %+v", res)
	}
	if _, err := os.Stat(filepath.Dir(lost)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the unloaded generation is still on disk: %v", err)
	}
	if res, err := d.Discard(ctx, "vm_lost", 3, "test"); err != nil || res.Found {
		t.Fatalf("a second discard: %+v %v", res, err)
	}
	if _, err := d.Discard(ctx, "../etc", 1, "test"); err == nil {
		t.Fatal("a bad mount id was taken")
	}
}
