package main

import (
	"os"
	"testing"
	"time"
)

// The steady-state sweep lets the control plane set a pushed memory image's
// lifetime (stopsnap.local_ttl_min, 60 min by default) only while the data disk
// has room; at stopSnapLongTTLMaxDiskPct, or with an unreadable disk, it falls
// back to the 15-minute floor by itself. The disk-pressure path never defers to
// the CP lifetime. See stopsnap_evict.go, "THE LIFETIME".

type evictAsk struct {
	olderThan time.Duration
	steady    bool
}

func recordAsks(t *testing.T, offer []string) *[]evictAsk {
	t.Helper()
	prevFn := evictableStopSnaps
	t.Cleanup(func() { evictableStopSnaps = prevFn })
	var asks []evictAsk
	evictableStopSnaps = func(olderThan time.Duration, _ int, steady bool) ([]string, error) {
		asks = append(asks, evictAsk{olderThan, steady})
		return offer, nil
	}
	return &asks
}

func withDisk(t *testing.T, pct int, ok bool) {
	t.Helper()
	prev := stopSnapDiskUsedPct
	t.Cleanup(func() { stopSnapDiskUsedPct = prev })
	stopSnapDiskUsedPct = func() (int, bool) { return pct, ok }
}

func TestSteadySweepLetsTheControlPlaneSetTheLifetimeWhileTheDiskHasRoom(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()
	asks := recordAsks(t, nil)
	withDisk(t, 69, true) // .121, the fullest prod host on 2026-10-16
	evictSteadyStateStopSnaps()
	if len(*asks) != 1 || !(*asks)[0].steady || (*asks)[0].olderThan != stopSnapLocalTTL {
		t.Fatalf("asks = %+v, want one steady ask with the %s floor for an older CP", *asks, stopSnapLocalTTL)
	}
}

func TestSteadySweepFallsBackToTheFloorAtTheDiskGuard(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()
	for _, tc := range []struct {
		name string
		pct  int
		ok   bool
	}{
		{"at the guard", stopSnapLongTTLMaxDiskPct, true},
		{"above the guard", 84, true},
		{"unreadable disk", 0, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			asks := recordAsks(t, nil)
			withDisk(t, tc.pct, tc.ok)
			evictSteadyStateStopSnaps()
			if len(*asks) != 1 || (*asks)[0].steady || (*asks)[0].olderThan != stopSnapLocalTTL {
				t.Fatalf("asks = %+v, want one NON-steady ask for the %s floor", *asks, stopSnapLocalTTL)
			}
		})
	}
}

func TestDiskPressurePathNeverDefersToTheControlPlaneLifetime(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()
	asks := recordAsks(t, nil)
	withDisk(t, 10, true) // even with an empty disk, the pressure ask is exact
	evictPushedStopSnaps(stopSnapPressureAge, "disk pressure")
	if len(*asks) != 1 || (*asks)[0].steady || (*asks)[0].olderThan != stopSnapPressureAge {
		t.Fatalf("asks = %+v, want one exact %s ask", *asks, stopSnapPressureAge)
	}
}

func TestSteadyLifetimeKeepsEverySafetyCheck(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()
	withDisk(t, 50, true)
	pushed := stagedStopped(t, "sbx_lt_pushed", true)
	running := stagedStopped(t, "sbx_lt_running", true)
	vmsMu.Lock()
	vms["sbx_lt_running"] = &vmEntry{}
	vmsMu.Unlock()
	defer func() { vmsMu.Lock(); delete(vms, "sbx_lt_running"); vmsMu.Unlock() }()
	locked := stagedStopped(t, "sbx_lt_locked", true)
	mu := getSnapUploadLock("sbx_lt_locked")
	mu.Lock() // a stop or its push owns it: never evicted underneath
	defer mu.Unlock()
	recordAsks(t, []string{"sbx_lt_pushed", "sbx_lt_running", "sbx_lt_locked"})

	if n, _ := evictSteadyStateStopSnaps(); n != 1 {
		t.Fatalf("evicted %d, want only the pushed, idle one", n)
	}
	if _, err := os.Stat(pushed); !os.IsNotExist(err) {
		t.Fatal("the offered, idle image was not evicted")
	}
	if _, err := os.Stat(running); err != nil {
		t.Fatal("a RUNNING sandbox's snapshot was removed by the steady sweep")
	}
	if _, err := os.Stat(locked); err != nil {
		t.Fatal("a snapshot whose stop/push holds the upload lock was removed")
	}
}

// At the line the volume block cache yields before the stop images lose the
// CP's lifetime. See stopsnap_evict.go, "THE VOLUME CACHE YIELDS FIRST".

func withVolumeYield(t *testing.T, yield func() int64) *int {
	t.Helper()
	prev := yieldVolumeCacheForStopSnaps
	t.Cleanup(func() { yieldVolumeCacheForStopSnaps = prev })
	calls := 0
	yieldVolumeCacheForStopSnaps = func() int64 { calls++; return yield() }
	return &calls
}

func TestPlanVolumeYieldForStopSnaps(t *testing.T) {
	const gib = int64(1) << 30
	total := int64(6944) * gib // a 6.78 TiB prod data disk
	pct := func(p int64) int64 { return total * p / 100 }
	for _, tc := range []struct {
		name              string
		used, vol, volMax int64
		want              int64
	}{
		{"under the line", pct(70), 1309 * gib, 1388 * gib, 0},
		{"under the hysteresis target", pct(73), 1309 * gib, 1388 * gib, 0},
		// .122 on 2026-10-30: 80% with a full cache. One sweep takes one pass.
		{"prod .122, capped per pass", pct(80), 1309 * gib, 1388 * gib, evictPassMaxBytes(total)},
		{"between the target and the line, exact need", pct(74), 1309 * gib, 1388 * gib, pct(74) - pct(73)},
		// Non-cache bytes fill the disk: emptying the cache to its floor still
		// leaves it over the line, so the cache is kept.
		{"cache cannot reach the line", pct(90), 400 * gib, 1388 * gib, 0},
		{"cache at its floor", pct(80), 347 * gib, 1388 * gib, 0},
		{"no volume daemon", pct(80), 0, 0, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := planVolumeYieldForStopSnaps(total, tc.used, tc.vol, tc.volMax); got != tc.want {
				t.Fatalf("plan = %d MiB, want %d MiB", got>>20, tc.want>>20)
			}
		})
	}
}

func TestSteadySweepKeepsTheControlPlaneLifetimeWhenTheVolumeCacheMakesRoom(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()
	asks := recordAsks(t, nil)
	withDisk(t, 78, true)
	calls := withVolumeYield(t, func() int64 {
		withDisk(t, 73, true) // the eviction freed enough
		return 400 << 30
	})
	evictSteadyStateStopSnaps()
	if *calls != 1 {
		t.Fatalf("volume cache asked to yield %d times, want 1", *calls)
	}
	if len(*asks) != 1 || !(*asks)[0].steady {
		t.Fatalf("asks = %+v, want one steady ask: the volume cache made room", *asks)
	}
}

func TestSteadySweepFallsBackWhenTheVolumeCacheCannotMakeRoom(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()
	asks := recordAsks(t, nil)
	withDisk(t, 82, true)
	calls := withVolumeYield(t, func() int64 { return 0 })
	evictSteadyStateStopSnaps()
	if *calls != 1 || len(*asks) != 1 || (*asks)[0].steady || (*asks)[0].olderThan != stopSnapLocalTTL {
		t.Fatalf("yield calls %d, asks = %+v, want one NON-steady ask for the %s floor", *calls, *asks, stopSnapLocalTTL)
	}
}

func TestSteadySweepLeavesTheVolumeCacheAloneUnderTheLine(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()
	recordAsks(t, nil)
	withDisk(t, 74, true)
	calls := withVolumeYield(t, func() int64 { return 1 << 30 })
	evictSteadyStateStopSnaps()
	if *calls != 0 {
		t.Fatalf("volume cache asked to yield %d times under the line", *calls)
	}
}
