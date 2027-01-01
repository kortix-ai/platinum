package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// An attach that starts a volume's client waits for the client's mount, not
// for a poll tick after it: sharedfsReady returns as the mount lands. With a
// local metad a client mounts in under 10 ms; the old wait (a 50 ms tick
// doubling to 1 s) never returned before 50 ms.
//
//	SHAREDFS_TEST_BIN=/path/to/sharedfs go test ./cmd/host-agent -run SharedfsReadySees
func TestSharedfsReadySeesTheMountWhenItLands(t *testing.T) {
	const vol = "vol_mountwait"
	orig := sharedfsTestRig(t, vol)
	if err := os.MkdirAll(filepath.Dir(sharedfsBin), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sharedfsBin, orig, 0o755); err != nil {
		t.Fatal(err)
	}
	best := time.Hour
	for i := 0; i < 5; i++ {
		sharedfsStop(vol)
		t0 := time.Now()
		if err := sharedfsReady(t.Context(), vol); err != nil {
			t.Fatal(err)
		}
		d := time.Since(t0)
		t.Logf("start %d: mounted and seen in %v", i, d.Round(100*time.Microsecond))
		if !sharedfsMounted(sharedfsRoot(vol)) {
			t.Fatal("sharedfsReady returned before the mount")
		}
		if d < best {
			best = d
		}
	}
	sharedfsStop(vol)
	if best >= 40*time.Millisecond {
		t.Fatalf("the fastest of 5 starts was seen mounted after %v: the wait polls instead of waking on the mount", best)
	}
}
