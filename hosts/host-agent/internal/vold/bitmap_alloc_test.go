//go:build linux

package vold

import (
	"encoding/binary"
	"errors"
	"fmt"
	"math/rand"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func allocatedBytes(t testing.TB, path string) int64 {
	t.Helper()
	var st unix.Stat_t
	if err := unix.Stat(path, &st); err != nil {
		t.Fatal(err)
	}
	return st.Blocks * 512
}

// A hole in the mapped bitmap is a SIGBUS waiting for a full disk: the page
// fault that fills it has to allocate, and vold died that way (losing the
// written bits of fsynced data). A dense file an older vold left sparse is
// allocated in full at open.
func TestOpenBitmapLeavesNoHoles(t *testing.T) {
	const nBlocks = 2048
	_, _, _, total := bitmapLayout(nBlocks)
	fresh := filepath.Join(t.TempDir(), "fresh.bm")
	b, err := openBitmapAs(fresh, nBlocks, false)
	if err != nil {
		t.Fatal(err)
	}
	if !b.dense {
		t.Fatal("a new dense bitmap opened in the leaf layout")
	}
	if a := allocatedBytes(t, fresh); a < total {
		t.Fatalf("fresh: %d of %d bytes allocated: the mapping can still fault on allocation", a, total)
	}
	b.close()
	path := filepath.Join(t.TempDir(), "epoch.bm")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	f.Write(append(bitmapMagic[:], make([]byte, 4)...))
	var n [8]byte
	binary.LittleEndian.PutUint64(n[:], nBlocks)
	f.WriteAt(n[:], 8)
	f.Truncate(total)
	f.Close()
	b, err = openBitmap(path, nBlocks)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer b.close()
	// st_blocks, not SEEK_HOLE: preallocated (unwritten) extents read as
	// zeros and SEEK_HOLE reports them as holes, but they are allocated.
	if a := allocatedBytes(t, path); a < total {
		t.Fatalf("%d of %d bytes allocated: the mapping can still fault on allocation", a, total)
	}
}

// A new epoch's bitmap costs its header and directory, and one page per
// leaf a write touched, allocated before the write's bit is stored, however
// large the image.
func TestLeafBitmapCostsWhatIsWritten(t *testing.T) {
	path := filepath.Join(t.TempDir(), "epoch.bm")
	nBlocks := int64(64<<40) / BlockSize // 64 TiB
	b, err := openBitmapAs(path, nBlocks, true)
	if err != nil {
		t.Fatal(err)
	}
	_, leafOff, _ := leafLayout(nBlocks)
	if a := allocatedBytes(t, path); a < leafOff || a > leafOff+64<<10 {
		t.Fatalf("fresh: %d bytes allocated, want the %d of header and directory", a, leafOff)
	}
	us := []int64{0, 1, leafUnits - 1, leafUnits, 5 * leafUnits, b.nUnits - 1}
	for _, u := range us {
		if err := b.setWritten(u, u+1); err != nil {
			t.Fatal(err)
		}
	}
	if err := b.setZero(9*leafUnits, 9*leafUnits+3); err != nil {
		t.Fatal(err)
	}
	// Leaves 0, 1, 5, 9 and the last.
	if a := allocatedBytes(t, path); a < leafOff+5*leafBytes || a > leafOff+5*leafBytes+64<<10 {
		t.Fatalf("after writes in 5 leaves: %d bytes allocated", a)
	}
	b.close()
	b, err = openBitmap(path, nBlocks)
	if err != nil {
		t.Fatal(err)
	}
	defer b.close()
	for _, u := range us {
		if b.state(u) != unitWritten {
			t.Fatalf("unit %d lost at reopen", u)
		}
	}
	if b.state(9*leafUnits+2) != unitZero || b.state(2) != unitNone {
		t.Fatal("states differ after reopen")
	}
	if got := b.setUnits.Load(); got != int64(len(us))+3 {
		t.Fatalf("setUnits = %d after reopen", got)
	}
	want := []int64{0, leafBlocks - 1, leafBlocks, 5 * leafBlocks, 9 * leafBlocks, nBlocks - 1}
	if got := b.dirtyBlocks(); fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("dirtyBlocks = %v, want %v", got, want)
	}
}

// writeDenseBitmap writes a bitmap file the way an older vold left one.
func writeDenseBitmap(t *testing.T, path string, nBlocks int64, written, zeros []int64) {
	t.Helper()
	sOff, wOff, zOff, total := bitmapLayout(nBlocks)
	buf := make([]byte, total)
	copy(buf, bitmapMagic[:])
	binary.LittleEndian.PutUint64(buf[8:], uint64(nBlocks))
	mark := func(off int64, u int64) {
		buf[sOff+u/unitsPerBlock] = 1
		w := off + (u/64)*8
		binary.LittleEndian.PutUint64(buf[w:], binary.LittleEndian.Uint64(buf[w:])|1<<(u%64))
	}
	for _, u := range written {
		mark(wOff, u)
	}
	for _, u := range zeros {
		mark(zOff, u)
	}
	if err := os.WriteFile(path, buf, 0o600); err != nil {
		t.Fatal(err)
	}
}

// An epoch an older vold left (dense layout) opens with its bits, takes new
// writes in the same layout, and still reads the same after another reopen,
// including its summary, which an older vold would read again on a
// rollback.
func TestDenseBitmapStillOpens(t *testing.T) {
	path := filepath.Join(t.TempDir(), "epoch.bm")
	const nBlocks = 300
	writeDenseBitmap(t, path, nBlocks, []int64{0, 5, 70 * unitsPerBlock}, []int64{299*unitsPerBlock + 1})
	b, err := openBitmap(path, nBlocks)
	if err != nil {
		t.Fatal(err)
	}
	if !b.dense || b.setUnits.Load() != 4 {
		t.Fatalf("dense=%v setUnits=%d", b.dense, b.setUnits.Load())
	}
	if b.state(5) != unitWritten || b.state(299*unitsPerBlock+1) != unitZero || b.state(6) != unitNone {
		t.Fatal("old bits not read")
	}
	if err := b.setWritten(200*unitsPerBlock, 200*unitsPerBlock+2); err != nil {
		t.Fatal(err)
	}
	b.close()
	b, err = openBitmap(path, nBlocks)
	if err != nil {
		t.Fatal(err)
	}
	defer b.close()
	if got := fmt.Sprint(b.dirtyBlocks()); got != "[0 70 200 299]" {
		t.Fatalf("dirtyBlocks = %s", got)
	}
	if b.state(200*unitsPerBlock+1) != unitWritten || b.summary[200] == 0 {
		t.Fatal("a write to an old epoch was not kept in its layout")
	}
}

// On a full filesystem the first write into a new leaf fails with ENOSPC
// through the error path (no SIGBUS), and leaves already allocated keep
// taking writes. Needs root to mount a small tmpfs.
func TestLeafBitmapFullDiskIsAnError(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root to mount a tmpfs")
	}
	dir := t.TempDir()
	if err := unix.Mount("tmpfs", dir, "tmpfs", 0, "size=1m"); err != nil {
		t.Skipf("mount tmpfs: %v", err)
	}
	defer unix.Unmount(dir, unix.MNT_DETACH)
	path := filepath.Join(dir, "epoch.bm")
	nBlocks := int64(16<<40) / BlockSize // 16 TiB: far more leaves than the disk holds
	b, err := openBitmapAs(path, nBlocks, true)
	if err != nil {
		t.Fatal(err)
	}
	defer b.close()
	if err := b.setWritten(0, 1); err != nil {
		t.Fatal(err)
	}
	// Fill the rest of the filesystem.
	fill, _ := os.Create(filepath.Join(dir, "fill"))
	chunk := make([]byte, 4096)
	for {
		if _, err := fill.Write(chunk); err != nil {
			break
		}
	}
	fill.Close()
	var enospc int
	for li := int64(1); li < 64; li++ {
		err := b.setWritten(li*leafUnits, li*leafUnits+1)
		if err == nil {
			continue
		}
		if !errors.Is(err, syscall.ENOSPC) {
			t.Fatalf("leaf %d: %v, want ENOSPC", li, err)
		}
		if b.state(li*leafUnits) != unitNone {
			t.Fatal("a failed write set its bit")
		}
		enospc++
	}
	if enospc == 0 {
		t.Fatal("no first write into a new leaf failed on a full disk")
	}
	// The allocated leaf keeps working, and every acknowledged bit is there.
	if err := b.setWritten(100, 200); err != nil {
		t.Fatal(err)
	}
	for _, u := range []int64{0, 150} {
		if b.state(u) != unitWritten {
			t.Fatalf("unit %d lost", u)
		}
	}
	t.Logf("%d of 63 first writes into new leaves failed with ENOSPC on the full tmpfs", enospc)
}

// Bits a process acknowledged survive its kill -9: the helper sets bits in
// many leaves, reports each acknowledged unit, and is killed mid-stream.
func TestLeafBitmapSurvivesKill(t *testing.T) {
	if p := os.Getenv("VOLD_BM_CRASH_HELPER"); p != "" {
		crashHelper(p)
		return
	}
	path := filepath.Join(t.TempDir(), "epoch.bm")
	cmd := exec.Command(os.Args[0], "-test.run=^TestLeafBitmapSurvivesKill$")
	cmd.Env = append(os.Environ(), "VOLD_BM_CRASH_HELPER="+path)
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	var acked []int64
	buf := make([]byte, 0, 1<<20)
	tmp := make([]byte, 64<<10)
	deadline := time.Now().Add(10 * time.Second)
	for len(acked) < 50000 && time.Now().Before(deadline) {
		n, rerr := out.Read(tmp)
		buf = append(buf, tmp[:n]...)
		for {
			i := indexByte(buf, '\n')
			if i < 0 {
				break
			}
			if u, err := strconv.ParseInt(string(buf[:i]), 10, 64); err == nil {
				acked = append(acked, u)
			}
			buf = buf[i+1:]
		}
		if rerr != nil {
			break
		}
	}
	cmd.Process.Signal(syscall.SIGKILL)
	cmd.Wait()
	if len(acked) < 1000 {
		t.Fatalf("helper acknowledged only %d units", len(acked))
	}
	b, err := openBitmap(path, int64(64<<40)/BlockSize)
	if err != nil {
		t.Fatal(err)
	}
	defer b.close()
	for _, u := range acked {
		if b.state(u) != unitWritten {
			t.Fatalf("acknowledged unit %d lost after kill -9 (%d acknowledged)", u, len(acked))
		}
	}
	t.Logf("%d acknowledged units over %d set, all present after kill -9", len(acked), b.setUnits.Load())
}

func indexByte(b []byte, c byte) int {
	for i, x := range b {
		if x == c {
			return i
		}
	}
	return -1
}

func crashHelper(path string) {
	b, err := openBitmapAs(path, int64(64<<40)/BlockSize, true)
	if err != nil {
		os.Exit(2)
	}
	r := rand.New(rand.NewSource(1))
	w := os.Stdout
	for {
		u := r.Int63n(b.nUnits)
		if b.setWritten(u, u+1) != nil {
			os.Exit(3)
		}
		fmt.Fprintf(w, "%d\n", u) // the acknowledgement
	}
}

// The leaf layout is only used where a page is 4 KiB: elsewhere a new
// bitmap is dense even when the leaf layout is asked for, and a leaf file
// (which this host could not have written) is refused, not opened.
func TestLeafLayoutNeeds4KPages(t *testing.T) {
	dir := t.TempDir()
	leaf := filepath.Join(dir, "leaf.bm")
	b, err := openBitmapAs(leaf, 128, true)
	if err != nil {
		t.Fatal(err)
	}
	b.close()
	defer func(ok bool) { leafPageOK = ok }(leafPageOK)
	leafPageOK = false
	b, err = openBitmapAs(filepath.Join(dir, "new.bm"), 128, true)
	if err != nil {
		t.Fatal(err)
	}
	if !b.dense {
		t.Fatal("a host without 4 KiB pages created a leaf bitmap")
	}
	b.close()
	if _, err := openBitmap(leaf, 128); err == nil || !strings.Contains(err.Error(), "4 KiB pages") {
		t.Fatalf("open of a leaf bitmap without 4 KiB pages: %v", err)
	}
}
