package main

// The backup clone must stay serialized.
//
// This gate was built to bound a FREEZE. Strict reflink (#593) removed the
// silent full copy, but prod still froze live VMs for 26-51s because four
// backups ran concurrently:
//
//   4 backup starts/minute → pauses 51,040 / 37,922 / 35,096 / 32,081 / 28,467 ms
//   ONE reflink of the same 60 GiB rootfs, timed in isolation: ~6,000 ms
//
// The pause is now gone entirely (see backuppause_test.go: FICLONE is atomic,
// so the guest can keep writing through its own backup). THE GATE STAYS ANYWAY,
// for the half of the measurement that was never about pausing: a reflink is
// O(extents), and four at once contend on the same spindle. The clone path
// scaled 1612 → 2971 → 4253 → 5218 ms as concurrency rose 1→4 on the same day.
//
// So the cost it bounds moved rather than vanished — it is no longer customer
// downtime, it is an I/O storm on a disk that also serves spawns.

import (
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestBackupPauseIsSerial(t *testing.T) {
	// Any overlap re-admits the disk contention this exists to remove.
	if c := cap(backupPauseGate); c != 1 {
		t.Fatalf("backup clone gate capacity is %d — concurrent reflinks re-admit the 28-51s copies", c)
	}
	var inFlight, peak int64
	var wg sync.WaitGroup
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			backupPauseGate <- struct{}{}
			n := atomic.AddInt64(&inFlight, 1)
			for {
				p := atomic.LoadInt64(&peak)
				if n <= p || atomic.CompareAndSwapInt64(&peak, p, n) {
					break
				}
			}
			time.Sleep(time.Millisecond)
			atomic.AddInt64(&inFlight, -1)
			<-backupPauseGate
		}()
	}
	wg.Wait()
	if peak > 1 {
		t.Fatalf("%d clones overlapped — the reflink window must be exclusive", peak)
	}
	if len(backupPauseGate) != 0 {
		t.Fatalf("gate leaked %d slot(s) — every later backup would block for ever", len(backupPauseGate))
	}
}

func backupGateSrc(t *testing.T) string {
	t.Helper()
	b, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(b)
	i := strings.Index(s, "backupPauseGate <- struct{}{}")
	if i < 0 {
		t.Fatal("backup clone gate is not acquired at all")
	}
	var out strings.Builder
	for _, line := range strings.Split(s[i:minInt(i+2600, len(s))], "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		out.WriteString(line)
		out.WriteByte('\n')
	}
	return out.String()
}

func TestGateIsReleasedOnEveryExit(t *testing.T) {
	// The paused version had THREE exits (pause fails, copy fails, success) and
	// leaked the slot on one of them — mutation testing caught it, review did
	// not. Removing the pause collapsed that to ONE exit: the release now sits
	// unconditionally after the copy, before the error is even examined, so
	// there is no path out that skips it. A slot lost on any path blocks every
	// later backup on the host for the agent's lifetime.
	src := backupGateSrc(t)
	acquire := strings.Count(src, "backupPauseGate <- struct{}{}")
	release := strings.Count(src, "<-backupPauseGate")
	if acquire != release {
		t.Fatalf("%d acquire(s) but %d release(s) — the gate leaks on some path", acquire, release)
	}
	// Nothing may return or break between acquire and release.
	held := src[strings.Index(src, "backupPauseGate <- struct{}{}"):strings.Index(src, "<-backupPauseGate")]
	for _, esc := range []string{"break", "return", "continue"} {
		if strings.Contains(held, esc) {
			t.Fatalf("a %q escapes the held window — that path leaks the slot", esc)
		}
	}
}

func TestGateDoesNotCoverTheUpload(t *testing.T) {
	// tar+zstd+S3 runs for MINUTES. Holding the gate across it would serialize
	// every backup on the host end-to-end, for no benefit — the contention being
	// bounded is the reflink's, and by then the reflink is long done.
	src := backupGateSrc(t)
	rel := strings.Index(src, "<-backupPauseGate")
	tar := strings.Index(src, "tar")
	if tar > 0 && rel > tar {
		t.Fatal("gate is still held when the tar/upload begins — throughput would collapse")
	}
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}
