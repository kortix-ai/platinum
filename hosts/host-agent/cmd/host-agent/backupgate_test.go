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
	// Keep the guard scoped to this command handler rather than a fixed byte
	// window: the integrity gate intentionally grew beyond the old 2600-byte
	// sample, which made this test report a fictional leaked slot.
	end := strings.Index(s[i:], "\n\tcase \"sandbox.restore_from_backup\":")
	if end < 0 {
		t.Fatal("could not find the end of the sandbox.backup handler")
	}
	for _, line := range strings.Split(s[i:i+end], "\n") {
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
	// Nothing may break or continue between acquire and release. The admitted
	// reflink hook may return an error, but that return exits only the hook;
	// runReflinkAdmitted returns to this handler and the release below still runs.
	held := src[strings.Index(src, "backupPauseGate <- struct{}{}"):strings.Index(src, "<-backupPauseGate")]
	for _, esc := range []string{"break", "continue"} {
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

// backupCaseSrc returns the WHOLE sandbox.backup case with comments stripped —
// acquire to the next case label. backupGateSrc above starts at the reflink and
// so cannot see the gate taken before it.
func backupCaseSrc(t *testing.T) string {
	t.Helper()
	b, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(b)
	i := strings.Index(s, `case "sandbox.backup":`)
	if i < 0 {
		t.Fatal("sandbox.backup case not found")
	}
	j := strings.Index(s[i:], `case "sandbox.restore_from_backup":`)
	if j < 0 {
		t.Fatal("cannot find the end of the sandbox.backup case")
	}
	var out strings.Builder
	for _, line := range strings.Split(s[i:i+j], "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		out.WriteString(line)
		out.WriteByte('\n')
	}
	return out.String()
}

// THE MISREADING THIS EXISTS TO KILL (2026-08-13). backupPauseGate wraps only
// the reflink, and TestGateDoesNotCoverTheUpload above requires exactly that.
// Read alone, those two facts say the tar+zstd+multi-GB-S3-upload that follows
// is unbounded — and on 2026-08-13 that reading drove an incident diagnosis and
// a proposal to gate the upload a SECOND time.
//
// It is not unbounded. acquireArchiveSlot() is taken BEFORE the reflink and
// released by defer, so archiveGate(2) covers the clone, the tar and the upload
// end-to-end. archiveGate's own comment says so ("archive + backup ... tar+zstd
// of a multi-GB rootfs FOLLOWED BY a multi-GB S3 upload"), and it has since the
// 2026-07-21 storm fix (#169).
//
// So this asserts the coverage the other test's phrasing hides, at the only
// place a reader of the backup path will look.
func TestBackupUploadIsBoundedByTheArchiveGate(t *testing.T) {
	src := backupCaseSrc(t)
	acq := strings.Index(src, "acquireArchiveSlot()")
	if acq < 0 {
		t.Fatal("sandbox.backup takes NO archive slot — clone, tar and a multi-GB " +
			"upload would run unbounded, which is the 2026-07-21 storm")
	}
	if !strings.Contains(src, "defer releaseArchiveSlot()") {
		t.Fatal("archive slot is not released by defer — an early break would leak it, " +
			"and a leaked slot stops every later backup AND archive on this host")
	}
	// Order is the whole point: acquired before the reflink, still held at the
	// upload. Anything else and the bound covers the cheap part only.
	for _, after := range []string{
		"cp\", \"--reflink=always\"", // the clone
		"stageBackupTarball(",        // tar+zstd
		"s3Client.Upload(",           // the multi-GB PUT
	} {
		k := strings.Index(src, after)
		if k < 0 {
			t.Fatalf("backup path no longer contains %q — this guard has gone blind", after)
		}
		if k < acq {
			t.Fatalf("%q runs BEFORE acquireArchiveSlot() — it escapes the storm bound", after)
		}
	}
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}
