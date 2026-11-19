package main

import (
	"math"
	"testing"
)

// usedPctBetween is readCPUUsedAndStealPct's arithmetic on two parsed lines.
func usedPctBetween(t *testing.T, a, b string) float64 {
	t.Helper()
	ta, ia, _, ok1 := parseCPUStatLine(a)
	tb, ib, _, ok2 := parseCPUStatLine(b)
	if !ok1 || !ok2 {
		t.Fatalf("parse failed: %q / %q", a, b)
	}
	dt, di := tb-ta, ib-ia
	return 100.0 * float64(dt-di) / float64(dt)
}

func near(a, b float64) bool { return math.Abs(a-b) < 0.05 }

// Guest time is already inside user (account_guest_time). Summing all ten
// columns counted it twice: 1000 ticks of which 600 were vCPUs and 1000 idle
// is 50% busy, and the old sum read it as (1000+600)/(2000+600) = 61.5%.
func TestCPUUsedCountsGuestTimeOnce(t *testing.T) {
	a := "cpu  0 0 0 0 0 0 0 0 0 0"
	b := "cpu  1000 0 0 1000 0 0 0 0 600 0"
	if got := usedPctBetween(t, a, b); !near(got, 50.0) {
		t.Fatalf("used = %.1f%%, want 50.0%% (guest counted once)", got)
	}
}

// Work the agent runs at nice 19 (backup tar|zstd) yields to guests by design:
// it must not read as saturation. A niced vCPU (guest_nice) is still a guest.
func TestCPUUsedLeavesNicedBackgroundOut(t *testing.T) {
	a := "cpu  0 0 0 0 0 0 0 0 0 0"
	// 200 user, 700 nice (all background), 100 idle: placement-busy is 20%.
	b := "cpu  200 700 0 100 0 0 0 0 0 0"
	if got := usedPctBetween(t, a, b); !near(got, 20.0) {
		t.Fatalf("used = %.1f%%, want 20.0%% (nice 19 background is free for guests)", got)
	}
	// Of 700 nice, 300 are a niced guest: those count, the other 400 do not.
	c := "cpu  200 700 0 100 0 0 0 0 0 300"
	if got := usedPctBetween(t, a, c); !near(got, 50.0) {
		t.Fatalf("used = %.1f%%, want 50.0%% (guest_nice is busy)", got)
	}
}

// iowait stays idle, steal stays busy, irq/softirq/system stay busy.
func TestCPUUsedKeepsTheOtherColumns(t *testing.T) {
	a := "cpu  0 0 0 0 0 0 0 0 0 0"
	b := "cpu  100 0 100 400 200 50 50 100 0 0" // busy 400 of 1000
	if got := usedPctBetween(t, a, b); !near(got, 40.0) {
		t.Fatalf("used = %.1f%%, want 40.0%%", got)
	}
	_, _, steal, _ := parseCPUStatLine(b)
	if steal != 100 {
		t.Fatalf("steal = %d, want 100", steal)
	}
}

// The prod sample that showed it (node-2, 20 s, 2026-10-18): 26.9% busy,
// 15.8 points of it guests; the agent published 36.9%.
func TestCPUUsedProdSample(t *testing.T) {
	a := "cpu  0 0 0 0 0 0 0 0 0 0"
	// per 1000 real ticks: 269 busy (158 of them guest, inside user), 731 idle
	b := "cpu  220 0 49 731 0 0 0 0 158 0"
	if got := usedPctBetween(t, a, b); !near(got, 26.9) {
		t.Fatalf("used = %.1f%%, want 26.9%%", got)
	}
}

func TestParseCPUStatLineRejectsJunk(t *testing.T) {
	for _, l := range []string{"", "cpu0 1 2 3 4 5", "intr 1 2 3", "cpu 1 x 3 4 5"} {
		if _, _, _, ok := parseCPUStatLine(l); ok {
			t.Fatalf("parsed %q", l)
		}
	}
	// old kernels with fewer columns still parse
	if tot, idle, _, ok := parseCPUStatLine("cpu  10 0 10 80 0"); !ok || tot != 100 || idle != 80 {
		t.Fatalf("short line: tot=%d idle=%d ok=%v", tot, idle, ok)
	}
}
