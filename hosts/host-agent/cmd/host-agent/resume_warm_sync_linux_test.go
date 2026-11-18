//go:build linux

package main

import (
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

const mib = 1 << 20

// coldSparseImage writes a sparse memory-ranges with three 8 MiB data extents in
// a 256 MiB file and drops it from the page cache, like a freshly stopped image
// whose memcg is gone. It skips the test where the cache cannot be dropped
// (tmpfs keeps every page resident by definition).
func coldSparseImage(t *testing.T) (dir string, dataBytes int64) {
	t.Helper()
	dir = t.TempDir()
	// The file/cache behavior is real; memory headroom is a controlled fixture
	// prerequisite, not an assumption about other jobs sharing the test host.
	meminfo := filepath.Join(dir, "meminfo")
	if err := os.WriteFile(meminfo, []byte("MemTotal: 8388608 kB\nMemAvailable: 4194304 kB\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	orig := meminfoPath
	meminfoPath = meminfo
	t.Cleanup(func() { meminfoPath = orig })
	path := filepath.Join(dir, "memory-ranges")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(256 * mib); err != nil {
		t.Fatal(err)
	}
	chunk := make([]byte, 8*mib)
	for i := range chunk {
		chunk[i] = byte(i*7 + 1)
	}
	for _, off := range []int64{0, 64 * mib, 200 * mib} {
		if _, err := f.WriteAt(chunk, off); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.Sync(); err != nil {
		t.Fatal(err)
	}
	_ = unix.Fadvise(int(f.Fd()), 0, 0, unix.FADV_DONTNEED)
	exts, data := dataExtents(int(f.Fd()), 256*mib)
	if data != 24*mib || len(exts) != 3 {
		f.Close()
		t.Skipf("filesystem does not report the holes (data=%d extents=%d)", data, len(exts))
	}
	if r := residentDataFraction(f, exts, data); r > 0.5 {
		f.Close()
		t.Skipf("page cache cannot be dropped here (resident %.0f%% after DONTNEED)", 100*r)
	}
	f.Close()
	return dir, data
}

func residentOf(t *testing.T, dir string) float64 {
	t.Helper()
	f, err := os.Open(filepath.Join(dir, "memory-ranges"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	fi, _ := f.Stat()
	exts, data := dataExtents(int(f.Fd()), fi.Size())
	return residentDataFraction(f, exts, data)
}

func TestSyncWarmReadsAColdImageAndLeavesItResident(t *testing.T) {
	// What the warm does (it reads exactly the data bytes of a measured-cold
	// image, no holes) is checked on every try. Whether those pages are still
	// resident right after also depends on the machine's page cache: a CI runner
	// read all 24 MiB in 67 ms and measured 15% resident at once (2026-11-16).
	// A shortfall is tried again on a fresh cold image, at most three times. Then
	// a plain read of the same extents decides: if it keeps them resident, the
	// warm is at fault and the test fails; if it doesn't, the machine cannot run
	// this test and it skips saying so (the sibling hot-image test does the same).
	var after float64
	for try := 1; try <= 3; try++ {
		dir, data := coldSparseImage(t)
		read, before, skipped := warmStopSnapMemorySync("sbx_test", dir, 5*time.Second)
		if skipped != "" {
			t.Fatalf("warm skipped a cold image: %q", skipped)
		}
		if before > 0.2 {
			t.Fatalf("resident before = %.2f, want a cold image", before)
		}
		if read != data {
			t.Fatalf("read %d bytes, want exactly the %d data bytes (holes must not be read)", read, data)
		}
		if after = residentOf(t, dir); after >= 0.9 {
			return
		}
		t.Logf("try %d: %.0f%% resident right after the warm read the image; again on a fresh image", try, 100*after)
	}
	dir, _ := coldSparseImage(t)
	plain := plainReadResident(t, dir)
	if plain < 0.9 {
		t.Skipf("the page cache here cannot keep the image resident: %.0f%% after the warm, %.0f%% after a plain read of the same extents", 100*after, 100*plain)
	}
	t.Fatalf("resident after the warm = %.2f three times, while a plain read of the same extents leaves %.2f resident", after, plain)
}

// plainReadResident reads the image's three data extents with ordinary reads
// and returns how much of them is resident right after: the most any warm can
// leave on this machine.
func plainReadResident(t *testing.T, dir string) float64 {
	t.Helper()
	f, err := os.Open(filepath.Join(dir, "memory-ranges"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	for _, off := range []int64{0, 64 * mib, 200 * mib} {
		if _, err := io.Copy(io.Discard, io.NewSectionReader(f, off, 8*mib)); err != nil {
			t.Fatal(err)
		}
	}
	return residentOf(t, dir)
}

func TestSyncWarmLeavesColdImageUnchangedWhenMemoryIsTight(t *testing.T) {
	dir, _ := coldSparseImage(t)
	if err := os.WriteFile(meminfoPath, []byte("MemTotal: 8388608 kB\nMemAvailable: 1048576 kB\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	read, before, why := warmStopSnapMemorySync("sbx_test", dir, 5*time.Second)
	if read != 0 || before < 0 || before > 0.2 {
		t.Fatalf("memory-constrained warm: read=%d resident=%.2f reason=%q, want no reads from a measured cold image", read, before, why)
	}
	if after := residentOf(t, dir); after < 0 || after > 0.2 {
		t.Fatalf("memory-constrained warm changed cold residency to %.2f", after)
	}
}

func TestSyncWarmLeavesAHotImageAlone(t *testing.T) {
	dir, data := coldSparseImage(t)
	f, err := os.Open(filepath.Join(dir, "memory-ranges"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	// Populate the three real data extents, not the 232 MiB of holes. Reading
	// the whole sparse file can evict the first data extent under memory pressure.
	populate := func() {
		var populated int64
		for _, off := range []int64{0, 64 * mib, 200 * mib} {
			n, err := io.Copy(io.Discard, io.NewSectionReader(f, off, 8*mib))
			if err != nil {
				t.Fatal(err)
			}
			populated += n
		}
		if populated != data {
			t.Fatalf("populated %d data bytes, want %d", populated, data)
		}
	}
	// A busy machine's page cache can drop part of the image between the
	// reads and the warm (CI 2026-11-15: resident 21% right after reading all
	// of it). Then the image was never hot and the test has not started:
	// populate again, at most three times. A warm that reads an image it
	// measured hot fails at once. A machine that cannot keep the 24 MiB
	// cached three times running cannot run this test, and skips saying so
	// (CI runners 2026-11-16: 31%, 48%, 24% right after reading it).
	for try := 1; ; try++ {
		populate()
		read, before, skipped := warmStopSnapMemorySync("sbx_test", dir, 5*time.Second)
		if before < syncWarmHotFrac {
			if try < 3 {
				t.Logf("try %d: %.0f%% resident right after reading the image; populating again", try, 100*before)
				continue
			}
			t.Skipf("the page cache here cannot keep the image hot: %.0f%% resident right after reading it, three times", 100*before)
		}
		if skipped != "hot" || read != 0 {
			t.Fatalf("hot image: read=%d skipped=%q (resident %.2f), want 0 and \"hot\"", read, skipped, before)
		}
		return
	}
}

func TestSyncWarmDisabledOrNoImageIsANoOp(t *testing.T) {
	if read, _, why := warmStopSnapMemorySync("sbx_test", t.TempDir(), 0); read != 0 || why != "disabled" {
		t.Fatalf("budget 0: read=%d why=%q", read, why)
	}
	if read, _, why := warmStopSnapMemorySync("sbx_test", t.TempDir(), time.Second); read != 0 || why != "no image" {
		t.Fatalf("no image: read=%d why=%q", read, why)
	}
}

func TestSyncWarmStopsAtItsBudget(t *testing.T) {
	dir, data := coldSparseImage(t)
	t0 := time.Now()
	read, _, _ := warmStopSnapMemorySync("sbx_test", dir, time.Nanosecond)
	if took := time.Since(t0); took > 2*time.Second {
		t.Fatalf("a 1 ns budget took %s", took)
	}
	if read >= data {
		t.Fatalf("a 1 ns budget read the whole image (%d bytes)", read)
	}
}

func TestSyncWarmBudgetKnob(t *testing.T) {
	for _, c := range []struct {
		env  string
		want time.Duration
	}{{"", 3 * time.Second}, {"0", 0}, {"1500", 1500 * time.Millisecond}, {"garbage", 3 * time.Second}, {"-5", 3 * time.Second}} {
		t.Setenv("PT_RESUME_SYNC_WARM_MS", c.env)
		if got := stopSnapSyncWarmBudget(); got != c.want {
			t.Fatalf("PT_RESUME_SYNC_WARM_MS=%q: %s, want %s", c.env, got, c.want)
		}
	}
}

// Past residencySampleAbove the residency is sampled, not walked page by page
// (a full mincore of a 12 GiB image cost 211-320 ms on prod), and the sample
// still tells a cold image from a warm one.
func TestResidencyIsSampledOnALargeImage(t *testing.T) {
	dir, data := coldSparseImage(t)
	oldAbove, oldWin, oldStride := residencySampleAbove, residencySampleWindow, residencySampleStride
	residencySampleAbove, residencySampleWindow, residencySampleStride = 1*mib, 256<<10, 1*mib
	t.Cleanup(func() {
		residencySampleAbove, residencySampleWindow, residencySampleStride = oldAbove, oldWin, oldStride
	})
	f, err := os.Open(filepath.Join(dir, "memory-ranges"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	exts, got := dataExtents(int(f.Fd()), 256*mib)
	if got != data {
		t.Fatalf("data = %d, want %d", got, data)
	}
	if r := residentDataSample(f, exts, data); r > 0.1 {
		t.Fatalf("a cold image sampled %.0f%% resident", 100*r)
	}
	buf := make([]byte, data)
	for _, e := range exts {
		if _, err := f.ReadAt(buf[:e.length], e.off); err != nil {
			t.Fatal(err)
		}
	}
	// What the sample is for: it agrees with the exact walk, taken right
	// after it. Where the page cache keeps what was read, both read it all and
	// must; where it drops pages at once (CI runners 2026-11-16: 31/32%,
	// 48/45%, 24/28% exact/sample right after a full read) they still agree,
	// and that is the property, not how much the kernel kept.
	r := residentDataSample(f, exts, data)
	exact := residentDataFraction(f, exts, data)
	if d := r - exact; d > 0.15 || d < -0.15 {
		t.Fatalf("the sample read %.0f%% resident, the exact walk %.0f%%: they must agree", 100*r, 100*exact)
	}
	if exact >= 0.9 && r < 0.9 {
		t.Fatalf("a fully read, fully resident image sampled only %.0f%% (exact walk %.0f%%)", 100*r, 100*exact)
	}
}

// cachestat and the mincore fallback must agree, extent by extent, on a
// partially resident image: the warm's skip decision reads whichever the
// kernel supports.
func TestResidencyByCachestatMatchesMincore(t *testing.T) {
	dir, _ := coldSparseImage(t)
	f, err := os.Open(filepath.Join(dir, "memory-ranges"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	// Cold again, and no readahead: the two reads below are then the only pages
	// in the cache, so both measures read half. The fixture lets up to half the
	// file stay cached after its DONTNEED, and readahead past the 4 MiB read adds
	// more; on a shared CI runner that read cachestat 0.594 against mincore 0.542
	// (2026-11-01), the two taken a moment apart while the cache moved.
	_ = unix.Fadvise(int(f.Fd()), 0, 0, unix.FADV_DONTNEED)
	_ = unix.Fadvise(int(f.Fd()), 0, 0, unix.FADV_RANDOM)
	// Bring back the first data extent and half of the second; leave the third
	// cold. Done again immediately before each measurement so those pages are
	// resident when it is taken, whatever else the host's cache did meanwhile.
	buf := make([]byte, 8*mib)
	pin := func() {
		if _, err := f.ReadAt(buf, 0); err != nil && err != io.EOF {
			t.Fatal(err)
		}
		if _, err := f.ReadAt(buf[:4*mib], 64*mib); err != nil && err != io.EOF {
			t.Fatal(err)
		}
	}
	pin()
	fi, _ := f.Stat()
	exts, data := dataExtents(int(f.Fd()), fi.Size())
	// What the warm relies on: both see the pinned half (never less), neither
	// invents a hot image out of a half-resident one, and they agree to within
	// the cache churn two syscalls apart can show (readahead, other jobs' reclaim).
	// A measure under the pinned half means the cache dropped pinned pages in
	// between (CI 2026-11-16: cachestat 0.467, mincore 0.520): pin and measure
	// again, at most three times. Reading hot fails at once.
	const floor, tol = 0.49, 0.1
	var got, byMincore float64
	for try := 1; ; try++ {
		pin()
		byCachestat, ok := residentByCachestat(f, exts)
		if !ok {
			t.Skip("kernel has no cachestat(2) (Linux < 6.5)")
		}
		got = float64(byCachestat) / float64(data)
		pin()
		byMincore = residentByMincore(f, exts, data)
		if got >= floor && byMincore >= floor {
			break
		}
		if try == 3 {
			t.Fatalf("resident: cachestat %.3f, mincore %.3f; want both >= %.2f (the pinned half)", got, byMincore, floor)
		}
		t.Logf("try %d: cachestat %.3f, mincore %.3f under the pinned half; pinning again", try, got, byMincore)
	}
	if got >= syncWarmHotFrac || byMincore >= syncWarmHotFrac {
		t.Fatalf("resident: cachestat %.3f, mincore %.3f; a half-resident image must not read hot (>= %.2f)", got, byMincore, syncWarmHotFrac)
	}
	if got-byMincore > tol || byMincore-got > tol {
		t.Fatalf("resident: cachestat %.3f, mincore %.3f; want within %.2f", got, byMincore, tol)
	}
	// Hot runs, as the hot-only warm asks: unaligned, small, many.
	runs := []fileExtent{{off: 4096 + 17, length: 3 * 4096}, {off: 66 * mib, length: 4096}, {off: 200 * mib, length: 2 * mib}}
	var runBytes int64
	for _, r := range runs {
		runBytes += r.length
	}
	if c, m := residentDataFraction(f, runs, runBytes), residentByMincore(f, runs, runBytes); c-m > 0.01 || m-c > 0.01 {
		t.Fatalf("hot runs: residentDataFraction %.3f, mincore %.3f", c, m)
	}
}

// The resume starts the warm before it knows whether the memory image is used;
// a resume that turns into a cold boot cancels it, and nothing more is read.
func TestSyncWarmStopsReadingOnceCancelled(t *testing.T) {
	dir, _ := coldSparseImage(t)
	cancel := make(chan struct{})
	close(cancel)
	read, _, why := warmStopSnapMemorySyncUntil("sbx_test", dir, 5*time.Second, cancel)
	if read != 0 || why != "cancelled" {
		t.Fatalf("cancelled warm: read=%d reason=%q, want nothing read and reason \"cancelled\"", read, why)
	}
	if after := residentOf(t, dir); after > 0.2 {
		t.Fatalf("cancelled warm left the image %.0f%% resident", 100*after)
	}
}
