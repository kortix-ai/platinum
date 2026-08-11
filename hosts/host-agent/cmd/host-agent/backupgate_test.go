package main

// The backup pause window must be serialized.
//
// Strict reflink (#593) removed the silent full copy, but prod STILL froze live
// VMs for 26-51s because four backups ran concurrently:
//
//   4 backup starts/minute → pauses 51,040 / 37,922 / 35,096 / 32,081 / 28,467 ms
//   ONE reflink of the same 60 GiB rootfs, timed in isolation: ~6,000 ms
//
// Identical to the concurrency scaling measured on the CLONE path the same day
// (1612 → 2971 → 4253 → 5218 ms as concurrency rose 1→4). Clones are gated;
// backups were not — and backups are the worse case, because a clone delays a
// spawn while a backup FREEZES A LIVE CUSTOMER VM.

import (
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestBackupPauseIsSerial(t *testing.T) {
	// Any overlap re-admits the contention this exists to remove.
	if c := cap(backupPauseGate); c != 1 {
		t.Fatalf("backup pause gate capacity is %d — concurrent pauses re-admit the 28-51s freezes", c)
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
		t.Fatalf("%d pauses overlapped — the freeze window must be exclusive", peak)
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
		t.Fatal("backup pause gate is not acquired at all")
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

func TestGateIsReleasedOnEveryPauseExit(t *testing.T) {
	// THREE exits from the window: pause fails, copy fails, success. Every one
	// must release — a slot lost on any path blocks all later backups for the
	// agent's lifetime, which is worse than the freezes being fixed.
	src := backupGateSrc(t)
	if n := strings.Count(src, "<-backupPauseGate"); n < 2 {
		t.Fatalf("only %d release site(s): the failed-pause path leaks the slot", n)
	}
	// The success release must come immediately after resume, not later.
	resume := strings.Index(src, `"resume"`)
	rel := strings.Index(src[resume:], "<-backupPauseGate")
	if resume < 0 || rel < 0 || rel > 300 {
		t.Fatal("the slot is not released right after resume — it would be held through the S3 upload")
	}
}

func TestGateDoesNotCoverTheUpload(t *testing.T) {
	// tar+zstd+S3 runs for MINUTES with the VM running. Holding the gate across
	// it would serialize all backups on the host for no availability benefit.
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
