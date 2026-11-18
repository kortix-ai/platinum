//go:build linux

package main

import (
	"bufio"
	"fmt"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"
)

// A residency check reads the page cache right after a warm put pages there. On
// the CI runner (an 8 GB guest running two packages at a time under -race) the
// kernel can reclaim them before the check looks: the 2026-11-17 Dev roll of
// 55b6d0968 read 0.42 resident right after a warm that read all 24 MiB, and 0 of
// 100 hot pages cached after a warm that read exactly those 100. Two of that
// day's 20 Dev rolls failed so (59ed6503b, 55b6d0968), each costing a re-roll.
//
// The two sync-warm tests settle that with a plain-read control (#3474); the
// hot-page warm has no plain-read equivalent (its reads are 100 scattered pages,
// readahead off), so it uses this instead.
//
// requireResident tells that apart from a warm that does not leave its reads
// cached. Each try runs the warm with its strict checks of what it read, and
// returns how many bytes it expected cached but found missing. Missing bytes
// while reclaim took at least as many host-wide are tried again after a pause,
// at most three times; missing bytes that reclaim cannot account for fail at
// once, as before. If reclaim accounts for the loss on every try, the runner
// cannot hold the pages and the residency check is skipped; what the warm read
// was still checked, strictly, on every try.

// vmstatPath is where pagesReclaimed reads the kernel's counters; the helper's
// own tests point it at a fixture.
var vmstatPath = "/proc/vmstat"

// reclaimRetryPause is the pause before try n+1 (times n): reclaim comes in bursts.
var reclaimRetryPause = 300 * time.Millisecond

// pagesReclaimed sums the pgsteal_* counters of /proc/vmstat: pages reclaim has
// taken, host-wide (kswapd, direct and khugepaged reclaim; newer kernels count
// the same pages again by anon and file, which only inflates a sum whose change
// is all that is used). ok is false where the counters cannot be read.
func pagesReclaimed() (n uint64, ok bool) {
	f, err := os.Open(vmstatPath)
	if err != nil {
		return 0, false
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		name, val, found := strings.Cut(sc.Text(), " ")
		if !found || !strings.HasPrefix(name, "pgsteal_") {
			continue
		}
		v, err := strconv.ParseUint(strings.TrimSpace(val), 10, 64)
		if err != nil {
			continue
		}
		n += v
		ok = true
	}
	return n, ok && sc.Err() == nil
}

type residencyVerdict int

const (
	residencyHeld      residencyVerdict = iota // every expected byte was cached
	residencyLost                              // bytes missing that reclaim cannot account for: a real failure
	residencyReclaimed                         // reclaim accounted for the missing bytes on every try
)

func residentUnlessReclaimed(t *testing.T, try func() (missing int64, what string)) (residencyVerdict, string) {
	t.Helper()
	page := int64(os.Getpagesize())
	var what string
	for n := 1; n <= 3; n++ {
		before, have := pagesReclaimed()
		var missing int64
		missing, what = try()
		if missing <= 0 {
			return residencyHeld, what
		}
		after, haveAfter := pagesReclaimed()
		var stolen int64
		if have && haveAfter && after > before {
			stolen = int64(after-before) * page
		}
		if stolen < missing {
			return residencyLost, fmt.Sprintf("%s; reclaim took %d bytes host-wide meanwhile, fewer than the %d missing", what, stolen, missing)
		}
		t.Logf("try %d: %s while reclaim took %d KiB host-wide; again", n, what, stolen>>10)
		time.Sleep(time.Duration(n) * reclaimRetryPause)
	}
	return residencyReclaimed, what
}

// requireResident fails or skips the test on residentUnlessReclaimed's verdict.
func requireResident(t *testing.T, try func() (missing int64, what string)) {
	t.Helper()
	switch v, what := residentUnlessReclaimed(t, try); v {
	case residencyLost:
		t.Fatal(what)
	case residencyReclaimed:
		t.Skipf("%s on every try, each while the kernel reclaimed at least that much: this runner cannot hold the pages (the warm's reads were checked on every try)", what)
	}
}

func fakeVmstat(t *testing.T, stolen uint64) string {
	t.Helper()
	p := t.TempDir() + "/vmstat"
	writeFakeVmstat(t, p, stolen)
	orig, origPause := vmstatPath, reclaimRetryPause
	vmstatPath, reclaimRetryPause = p, 0
	t.Cleanup(func() { vmstatPath, reclaimRetryPause = orig, origPause })
	return p
}

func writeFakeVmstat(t *testing.T, p string, stolen uint64) {
	t.Helper()
	body := fmt.Sprintf("nr_free_pages 7\npgscan_kswapd 900\npgsteal_kswapd %d\npgsteal_direct 0\nworkingset_refault_file 3\n", stolen)
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestPagesReclaimedSumsOnlyTheStealCounters(t *testing.T) {
	p := fakeVmstat(t, 10)
	if err := os.WriteFile(p, []byte("nr_free_pages 7\npgscan_kswapd 900\npgsteal_kswapd 10\npgsteal_direct 5\npgsteal_khugepaged 1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if n, ok := pagesReclaimed(); !ok || n != 16 {
		t.Fatalf("pagesReclaimed = %d, %v; want 16 (pgsteal_* only), true", n, ok)
	}
	vmstatPath = p + ".missing"
	if _, ok := pagesReclaimed(); ok {
		t.Fatal("an unreadable vmstat read ok")
	}
}

// A warm whose pages are missing while nothing was reclaimed did not leave its
// reads cached: that fails at once, on the first try, as the checks always did.
func TestResidencyLossReclaimCannotExplainFailsAtOnce(t *testing.T) {
	fakeVmstat(t, 100)
	tries := 0
	v, what := residentUnlessReclaimed(t, func() (int64, string) { tries++; return 4096, "page 0 not cached" })
	if v != residencyLost || tries != 1 {
		t.Fatalf("verdict %d after %d tries (%s); want lost after 1", v, tries, what)
	}
}

// Reclaim that took fewer bytes than went missing does not explain the loss either.
func TestResidencyLossLargerThanTheReclaimFails(t *testing.T) {
	p := fakeVmstat(t, 100)
	tries := 0
	v, _ := residentUnlessReclaimed(t, func() (int64, string) {
		tries++
		writeFakeVmstat(t, p, 101) // one page reclaimed, ten missing
		return 10 * int64(os.Getpagesize()), "10 pages not cached"
	})
	if v != residencyLost || tries != 1 {
		t.Fatalf("verdict %d after %d tries; want lost after 1", v, tries)
	}
}

// The CI shape: reclaim took the pages once; the next try holds them.
func TestResidencyLossReclaimExplainsIsTriedAgain(t *testing.T) {
	p := fakeVmstat(t, 100)
	tries := 0
	v, _ := residentUnlessReclaimed(t, func() (int64, string) {
		tries++
		if tries == 1 {
			writeFakeVmstat(t, p, 100+4096) // 16 MiB of 4 KiB pages reclaimed meanwhile
			return 4096, "page 0 not cached"
		}
		return 0, ""
	})
	if v != residencyHeld || tries != 2 {
		t.Fatalf("verdict %d after %d tries; want held after 2", v, tries)
	}
}

// Reclaim taking the pages on every try: the runner cannot hold them; skipped, not failed.
func TestResidencyReclaimedOnEveryTryIsReported(t *testing.T) {
	p := fakeVmstat(t, 0)
	var stolen uint64
	tries := 0
	v, _ := residentUnlessReclaimed(t, func() (int64, string) {
		tries++
		stolen += 4096
		writeFakeVmstat(t, p, stolen)
		return 4096, "page 0 not cached"
	})
	if v != residencyReclaimed || tries != 3 {
		t.Fatalf("verdict %d after %d tries; want reclaimed after 3", v, tries)
	}
}
