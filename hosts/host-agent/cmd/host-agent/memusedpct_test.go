package main

import (
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Both fixtures below are /proc/meminfo captured from production hosts on
// 2026-08-13 (`ssh pt-host-ams-N cat /proc/meminfo`), truncated after
// SReclaimable — the values are verbatim, nothing was rounded or invented. They
// are the evidence for the one decision this metric makes: MemAvailable, never
// MemFree.

// pt-host-ams-1: 202 GiB of page cache, and a third of RAM entirely free.
const meminfoAms1 = `MemTotal:       395575156 kB
MemFree:        134241480 kB
MemAvailable:   332655304 kB
Buffers:          442944 kB
Cached:         212623824 kB
SwapCached:            0 kB
Active:         37188508 kB
Inactive:       176130376 kB
Unevictable:       34320 kB
Mlocked:           28692 kB
SwapTotal:             0 kB
SwapFree:              0 kB
Dirty:               560 kB
Writeback:             0 kB
AnonPages:        286664 kB
Mapped:         35810580 kB
Shmem:          35641460 kB
KReclaimable:   24370076 kB
Slab:           32305952 kB
SReclaimable:   24370076 kB
`

// pt-host-ams-2, the sharp case: 300 GiB of page cache and only 46 GiB free.
// This host is HEALTHY — 325 GiB of its 377 GiB is available — and a
// MemFree-based metric would report it at 87.8% used, a hair under the 90
// refuse threshold, on a host that has more free memory than most fleets own.
const meminfoAms2 = `MemTotal:       395575200 kB
MemFree:        48192036 kB
MemAvailable:   340984480 kB
Buffers:         1147596 kB
Cached:         315128872 kB
SwapCached:            0 kB
Active:         33222532 kB
Inactive:       283225152 kB
Unevictable:       31632 kB
Mlocked:           28560 kB
SwapTotal:             0 kB
SwapFree:              0 kB
Dirty:               204 kB
Writeback:             0 kB
AnonPages:        202940 kB
Mapped:         34117824 kB
Shmem:          33973000 kB
KReclaimable:   16470032 kB
Slab:           19293420 kB
SReclaimable:   16470032 kB
`

func mustPct(t *testing.T, meminfo string) float64 {
	t.Helper()
	pct, ok := memUsedPctFrom(meminfo)
	if !ok {
		t.Fatal("a real /proc/meminfo must always parse")
	}
	return pct
}

// The formula itself, against real text. The tolerance is 0.01 percentage
// points: tight enough that every arithmetic mutation this formula admits moves
// the answer by WHOLE points and dies here (÷MemAvailable → 18.9%, ×100 dropped
// → 0.16%, total/avail swapped → clamped 0%), loose enough that a last-decimal
// rounding change is not a test failure. Exactness to 0.001 pins float
// formatting, not behaviour.
func TestMemUsedPctMatchesCapturedProdMeminfo(t *testing.T) {
	for _, tc := range []struct {
		host    string
		meminfo string
		want    float64
	}{
		{"pt-host-ams-1", meminfoAms1, 15.906},
		{"pt-host-ams-2", meminfoAms2, 13.800},
	} {
		if got := mustPct(t, tc.meminfo); math.Abs(got-tc.want) > 0.01 {
			t.Errorf("%s: want %.3f%%, got %.3f%%", tc.host, tc.want, got)
		}
	}
}

// THE TRAP, stated as a test. The retired per-sandbox mem_used_mb counted page
// cache as used; page cache is reclaimable, so that number said "full" about
// hosts with hundreds of gigabytes to spare. ams-2 carries 300 GiB of cache:
// the correct metric reads 13.8%, the MemFree one reads 87.8%. Publish the
// wrong one behind a 90% refuse threshold and the scheduler stops placing on a
// healthy fleet — this host would be 2.2 points from unplaceable.
func TestMemUsedPctDoesNotCountPageCacheAsUsed(t *testing.T) {
	got := mustPct(t, meminfoAms2)
	if got > 25 {
		t.Fatalf("page cache is being counted as used: %.1f%% on a host with 300 GiB of reclaimable cache", got)
	}
	// What the MemFree-based mutant would have produced on this same input.
	// Named explicitly so the failure message points at the actual mistake.
	const memFreeBased = 87.817
	if math.Abs(got-memFreeBased) < 1 {
		t.Fatalf("metric is MemFree-based (%.1f%%), must be MemAvailable-based", got)
	}
	// Same host, same instant: the two formulas must be far apart, or the
	// fixture has stopped exercising the distinction it was chosen for.
	if memFreeBased-got < 50 {
		t.Fatalf("fixture no longer discriminates: correct=%.1f%% vs MemFree=%.1f%%", got, memFreeBased)
	}
}

// Guest RAM must NOT hide inside the reclaimable cache term, or the metric
// would under-report the very thing it is measuring. It doesn't: guest memory
// is Shmem (shared=on memfd) and MemAvailable excludes Shmem. ams-2 holds
// 32 GiB of Shmem and reads 13.8% used against 377 GiB — 32/377 = 8.6%, so most
// of the reported usage IS the guests.
func TestMemUsedPctCountsGuestShmemAsUsed(t *testing.T) {
	const shmemPctOfTotal = 100.0 * 33973000.0 / 395575200.0 // 8.59%
	if got := mustPct(t, meminfoAms2); got < shmemPctOfTotal {
		t.Fatalf("guest Shmem (%.1f%% of RAM) is not being counted as used: metric says %.1f%%",
			shmemPctOfTotal, got)
	}
}

// FAIL-SAFE DIRECTION. Unreadable or unparseable /proc/meminfo must yield
// ok=false so the caller OMITS the field. The CP's clause COALESCEs a missing
// key to 0, so omitting and reporting 0 place identically TODAY — but the two
// stay distinguishable in the row, which is what lets the CP be flipped to
// fail-closed later without touching the agent. Sending a fabricated 0 would
// throw that away permanently.
func TestMemUsedPctReportsNothingRatherThanZero(t *testing.T) {
	for _, tc := range []struct{ name, meminfo string }{
		{"empty file", ""},
		{"garbage", "not a meminfo at all\n"},
		// A kernel too old for MemAvailable (pre-3.14). Approximating from
		// MemFree is the exact bug this metric exists to avoid.
		{"no MemAvailable", "MemTotal:       395575156 kB\nMemFree:        134241480 kB\n"},
		{"no MemTotal", "MemAvailable:   332655304 kB\n"},
		{"zero MemTotal", "MemTotal:              0 kB\nMemAvailable:          0 kB\n"},
		{"unparseable values", "MemTotal:       xyz kB\nMemAvailable:   abc kB\n"},
	} {
		pct, ok := memUsedPctFrom(tc.meminfo)
		if ok {
			t.Errorf("%s: must report nothing, got %.2f%% ok=true", tc.name, pct)
		}
		if pct != 0 {
			t.Errorf("%s: the not-ok value must be inert, got %.2f", tc.name, pct)
		}
	}
}

// The same fail-safe, but through readMemUsedPct rather than the pure parser —
// the /proc read is its own failure mode and was NOT covered by the parser
// tests above (a mutation campaign proved it: flipping this function's error
// branch to ok=true survived every other test in this file).
func TestReadMemUsedPctOmitsWhenProcFileUnreadable(t *testing.T) {
	orig := meminfoPath
	t.Cleanup(func() { meminfoPath = orig })
	dir := t.TempDir()

	meminfoPath = filepath.Join(dir, "no-such-file")
	if pct, ok := readMemUsedPct(); ok || pct != 0 {
		t.Fatalf("missing /proc/meminfo must report nothing, got %.2f%% ok=%v", pct, ok)
	}

	// Readable but truncated — e.g. a /proc that has decayed the way node-4's
	// /dev did on 2026-07-22. Present-but-useless must fail the same way.
	p := filepath.Join(dir, "meminfo")
	if err := os.WriteFile(p, []byte("MemTotal:       395575200 kB\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	meminfoPath = p
	if pct, ok := readMemUsedPct(); ok || pct != 0 {
		t.Fatalf("truncated /proc/meminfo must report nothing, got %.2f%% ok=%v", pct, ok)
	}

	// And the happy path through the same function, so "always omits" can never
	// be mistaken for correct.
	if err := os.WriteFile(p, []byte(meminfoAms2), 0o644); err != nil {
		t.Fatal(err)
	}
	if pct, ok := readMemUsedPct(); !ok || math.Abs(pct-13.800) > 0.01 {
		t.Fatalf("want 13.800%% ok=true from a real meminfo, got %.3f%% ok=%v", pct, ok)
	}
}

// The inverse of the test above, and the reason presence is tracked separately
// from the value: a genuinely exhausted host reports MemAvailable: 0. Treating
// that as "missing" would drop the metric at the exact moment it matters, and
// the host would keep attracting placement all the way into the OOM killer.
func TestMemUsedPctReportsOneHundredOnAnExhaustedHost(t *testing.T) {
	pct, ok := memUsedPctFrom("MemTotal:       395575156 kB\nMemAvailable:          0 kB\n")
	if !ok {
		t.Fatal("MemAvailable: 0 is a real reading, not a missing one — it must be reported")
	}
	if pct != 100 {
		t.Fatalf("want 100%% used, got %.2f%%", pct)
	}
}

// The CP's heartbeat schema bounds this field to [0,100] and rejects the WHOLE
// beat outside it, which would cost the host its ownedSandboxes report too.
func TestMemUsedPctStaysInSchemaRange(t *testing.T) {
	for _, tc := range []struct {
		name, meminfo string
		want          float64
	}{
		{"MemAvailable above MemTotal", "MemTotal:  1000 kB\nMemAvailable:  4000 kB\n", 0},
		{"MemAvailable equals MemTotal", "MemTotal:  1000 kB\nMemAvailable:  1000 kB\n", 0},
	} {
		pct, ok := memUsedPctFrom(tc.meminfo)
		if !ok || pct != tc.want {
			t.Errorf("%s: want %.0f%% ok=true, got %.2f%% ok=%v", tc.name, tc.want, pct, ok)
		}
	}
}

// The metric is worthless if the heartbeat sends it unconditionally: an
// unreadable /proc/meminfo would then publish 0, and a 0 is not inert on the CP
// side — hostHealthGate reads it as "this host is empty" and the scheduler
// prefers it. Pin that the only assignment sits inside the ok branch. Comments
// stripped so prose about the guard can never stand in for the guard.
func TestHeartbeatOmitsMemUsedPctWhenUnmeasured(t *testing.T) {
	b, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	var src strings.Builder
	for _, line := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		src.WriteString(line)
		src.WriteByte('\n')
	}
	lines := strings.Split(src.String(), "\n")
	idx := -1
	n := 0
	for i, l := range lines {
		if strings.Contains(l, `body["memUsedPct"]`) {
			n++
			idx = i
		}
	}
	if n != 1 || idx <= 0 {
		t.Fatalf("want exactly one memUsedPct assignment with a line above it, found %d at line %d", n, idx)
	}
	// Exact adjacency, not "a guard appears somewhere above". A looser window
	// let a real mutant through: hoisting the call to `pct, _ := ...` on its own
	// line and assigning unconditionally still had the ok-guard of the CPU block
	// in view, so the check passed while the field was being sent as 0.
	const guard = "if pct, ok := readMemUsedPct(); ok {"
	if prev := strings.TrimSpace(lines[idx-1]); prev != guard {
		t.Fatalf("memUsedPct must sit directly inside %q; the preceding line was %q", guard, prev)
	}
}

// This branch carries the MEASURED RAM GATE and nothing else. The balloon is a
// separate change with a separate risk profile (a new PCI device in every cold
// boot, for a win that is small by measurement: cold-booted guests never fault
// untouched pages, so free page reporting can only return memory a workload
// touched and freed, and the 100%-resident VMs are the RESTORED ones, which
// take their shape from a snapshot config and never see a --balloon flag).
// Mixing them would put the gate's deploy behind the balloon's risk review.
func TestNoBalloonRidesAlongOnThisBranch(t *testing.T) {
	b, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		if strings.Contains(line, "--balloon") || strings.Contains(line, "PT_BALLOON") {
			t.Fatalf("balloon code must not ride on the measured-RAM-gate branch: %q", strings.TrimSpace(line))
		}
	}
}
