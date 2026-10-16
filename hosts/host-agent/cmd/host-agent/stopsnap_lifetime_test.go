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
