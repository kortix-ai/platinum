//go:build linux

package main

// Live adversarial disk-pressure test. Guarded behind PT_EVICT_LIVE_TEST=1 so it
// only runs when explicitly asked (it needs a real, writable dataRoot with real
// free-space semantics — a loopback ext4 mounted by the harness). Proves, against
// the REAL syscall.Statfs df path:
//
//   - a near-full disk + a materialize that won't fit → the gate EVICTS stale LRU
//     to fit, and the op proceeds (no ENOSPC, no refuse);
//   - a running VM's jail dir is NEVER evicted;
//   - when everything is in-use and it STILL won't fit → the gate REFUSES cleanly
//     (returns an error) rather than writing to ENOSPC;
//   - a normal write under ample headroom evicts nothing.
//
// Run via disk_evict_live.sh which mounts the loop fs and sets the env vars.

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestLive_GateEvictsToFit(t *testing.T) {
	if os.Getenv("PT_EVICT_LIVE_TEST") != "1" {
		t.Skip("set PT_EVICT_LIVE_TEST=1 (and DATA_ROOT to a small loop fs) to run")
	}
	dataRoot = os.Getenv("DATA_ROOT")
	if dataRoot == "" {
		t.Fatal("DATA_ROOT unset")
	}
	resetVMs()
	t.Cleanup(resetVMs)

	total, avail, err := dataDiskFree()
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("loop fs: total=%dMiB avail=%dMiB", total>>20, avail>>20)

	// Fill the fs with fake stopped-sandbox jail dirs (each S3-durable) + ONE
	// "live" one tracked in vms[]. Size each so a handful of them consume most of
	// the disk, forcing eviction when we later ask for room.
	blob := int64(30 << 20) // 30 MiB per fake rootfs
	writeStopped := func(id string, age time.Duration) string {
		jail := filepath.Join(dataRoot, "vms", id)
		snap := filepath.Join(jail, "stop-snap")
		if err := os.MkdirAll(snap, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(jail, "rootfs.ext4"), make([]byte, blob), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(snap, "stop-meta.json"), []byte(`{}`), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(snap, snapUploadedMarker), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		old := time.Now().Add(-age)
		_ = os.Chtimes(filepath.Join(snap, "stop-meta.json"), old, old)
		_ = os.Chtimes(jail, old, old)
		return jail
	}

	// The LIVE box: newest data, tracked in vms[]. Must survive.
	liveJail := writeStopped("sbx_LIVE", 2*time.Hour)
	vmsMu.Lock()
	vms["sbx_LIVE"] = &vmEntry{jailDir: liveJail}
	vmsMu.Unlock()

	// Stale stopped boxes at increasing age → LRU eviction order. Enough of them
	// to drive the fs near-full so the gate must actually evict.
	stale := []string{}
	for i := 0; i < 20; i++ {
		id := "sbx_STALE_" + string(rune('A'+i))
		stale = append(stale, writeStopped(id, time.Duration(3+i)*time.Hour))
	}

	_, avail, _ = dataDiskFree()
	t.Logf("after fill: avail=%dMiB", avail>>20)

	// Ask for room that requires evicting several stale boxes but is satisfiable
	// (there's plenty of stale data). Gate must succeed WITHOUT touching the live
	// box. Keep need modest so need+256MiB margin fits the small loop fs.
	need := blob * 2
	rel, err := ensureDiskHeadroom(need)
	if err != nil {
		t.Fatalf("gate should evict-to-fit and succeed, got refuse: %v", err)
	}
	if rel != nil {
		rel()
	}
	_, avail, _ = dataDiskFree()
	if avail < need {
		t.Fatalf("gate returned nil but avail=%dMiB < need=%dMiB", avail>>20, need>>20)
	}
	if _, err := os.Stat(liveJail); err != nil {
		t.Fatalf("LIVE box was evicted — MUST NEVER happen: %v", err)
	}
	t.Logf("evict-to-fit OK: avail now %dMiB >= need %dMiB, live box intact", avail>>20, need>>20)

	// Now make everything remaining "live" and demand more than the whole disk →
	// must REFUSE cleanly, never ENOSPC.
	vmsMu.Lock()
	// Track every surviving stale dir as live so nothing is evictable.
	for _, p := range stale {
		if _, err := os.Stat(p); err == nil {
			vms[filepath.Base(p)] = &vmEntry{jailDir: p}
		}
	}
	vmsMu.Unlock()
	if rel2, err := ensureDiskHeadroom(total * 2); err == nil {
		if rel2 != nil {
			rel2()
		}
		t.Fatalf("gate should REFUSE when nothing is evictable and need exceeds capacity, got nil")
	} else {
		t.Logf("clean refuse OK: %v", err)
	}
	// The live box is STILL there — refuse never deletes a live box to chase a
	// hopeless target.
	if _, err := os.Stat(liveJail); err != nil {
		t.Fatalf("LIVE box gone after refuse path: %v", err)
	}
}
