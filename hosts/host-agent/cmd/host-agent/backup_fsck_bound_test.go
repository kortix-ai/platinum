package main

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// fsckTestImage is an empty file standing in for a rootfs; the tools under
// test are scripts that never open it.
func fsckTestImage(t *testing.T) string {
	t.Helper()
	img := filepath.Join(t.TempDir(), "rootfs.ext4")
	if err := os.WriteFile(img, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	return img
}

// floodScript prints 20,000 benign live-capture corrections (about 1.2 MB),
// one structural finding in the middle of them, and exits 1 (corrected), the
// shape of e2fsck -fy over an image a guest wrote to print without end.
const floodStructural = "Inode 13 has illegal block(s).  Clear? yes"

const floodScript = `awk 'BEGIN {
	for (i = 0; i < 20000; i++) {
		printf "Free blocks count wrong for group #%d (100, counted=99).\nFix? yes\n\n", i
		if (i == 10000) print "` + floodStructural + `"
	}
	exit 1
}'`

// The capture keeps the two ends of a long output; the verdict still reads
// every line, so a structural finding cannot hide in the middle that is left
// out. The whole output used to be held in the agent's memory.
func TestFsckOutputIsBoundedAndEveryLineIsJudged(t *testing.T) {
	t.Setenv("PT_GUESTFS_JAIL", "off") // the direct run: real pipes, no jail prerequisites
	img := fsckTestImage(t)

	out, err := guestFS(img, "sh", "-c", floodScript, "sh", img).combinedOutput()
	var ee *exec.ExitError
	if !errors.As(err, &ee) || ee.ExitCode() != 1 {
		t.Fatalf("exit status not passed through: %v", err)
	}
	if len(out) > 2*guestFSOutputKeep+128 {
		t.Fatalf("combinedOutput returned %d bytes; the bound is %d at each end", len(out), guestFSOutputKeep)
	}
	if !bytes.HasPrefix(out, []byte("Free blocks count wrong for group #0 ")) ||
		!bytes.HasSuffix(out, []byte("group #19999 (100, counted=99).\nFix? yes\n\n")) ||
		!bytes.Contains(out, []byte("bytes of output omitted")) {
		t.Fatalf("not the two ends around a count: %.120q ... %.120q", out[:120], out[len(out)-120:])
	}

	o, err := fsckExt4Command(img, "sh", "-c", floodScript, "sh", img)
	if err != nil {
		t.Fatal(err)
	}
	if !o.Repaired || len(o.Structural) != 1 || o.Structural[0] != floodStructural {
		t.Fatalf("repaired=%v structural=%q, want the one finding from the middle", o.Repaired, o.Structural)
	}
	if len(o.Output) > 400+len("…") {
		t.Fatalf("Output is %d bytes", len(o.Output))
	}
}

// The streamed verdict is the one structuralFsckFindings gives on the whole
// output, for the recorded outputs the classifier is tested on, however the
// output is split into writes.
func TestStreamedFsckVerdictMatchesTheWholeOutput(t *testing.T) {
	for name, full := range map[string]string{
		"benign":     benignLiveCaptureFsck,
		"structural": structuralDamageFsck,
		"many":       strings.Repeat(floodStructural+"\n", 30) + "no newline at the end",
	} {
		want := structuralFsckFindings(full)
		for _, chunk := range []int{1, 7, 4096, len(full)} {
			var got []string
			o := newGuestFSOutput(func(line []byte, cut bool) {
				if f, ok := structuralFsckLine(string(line), cut); ok && len(got) < fsckStructuralMax {
					got = append(got, f)
				}
			})
			for b := []byte(full); len(b) > 0; {
				n := chunk
				if n > len(b) {
					n = len(b)
				}
				_, _ = o.Write(b[:n])
				b = b[n:]
			}
			if out := o.done(); string(out) != full {
				t.Fatalf("%s/%d: a short output came back changed", name, chunk)
			}
			if fmt.Sprint(got) != fmt.Sprint(want) {
				t.Fatalf("%s/%d: streamed %q, whole output %q", name, chunk, got, want)
			}
		}
	}
}

// A line past guestFSLineMax is handed over cut, and judged structural.
func TestFsckOverlongLineIsStructural(t *testing.T) {
	var lines int
	var cutLen int
	o := newGuestFSOutput(func(line []byte, cut bool) {
		lines++
		if cut {
			cutLen = len(line)
		}
	})
	long := "Free blocks count wrong " + strings.Repeat("x", guestFSLineMax)
	_, _ = o.Write([]byte(long + "\nPass 5\n"))
	o.done()
	if lines != 2 || cutLen != guestFSLineMax {
		t.Fatalf("lines=%d cut line=%d bytes", lines, cutLen)
	}
	if f, ok := structuralFsckLine(long[:guestFSLineMax], true); !ok || len(f) > 300 {
		t.Fatalf("a cut line judged ok=%v, finding of %d bytes", ok, len(f))
	}
}

// The backup's e2fsck runs under backupFsckTimeout; the restore's does not
// (a user is waiting on it, and it is not the backup gate's to bound).
func TestBackupFsckCarriesItsTimeout(t *testing.T) {
	img := fsckTestImage(t)
	var timeouts []time.Duration
	old := guestFSRunHook
	guestFSRunHook = func(tool guestFSTool) ([]byte, error) {
		timeouts = append(timeouts, tool.Timeout)
		return nil, nil
	}
	t.Cleanup(func() { guestFSRunHook = old })
	if _, err := fsckExt4Idle(img); err != nil {
		t.Fatal(err)
	}
	if _, err := fsckExt4(img); err != nil {
		t.Fatal(err)
	}
	if len(timeouts) != 2 || timeouts[0] != 30*time.Minute || timeouts[0] != backupFsckTimeout || timeouts[1] != 0 {
		t.Fatalf("timeouts %v, want [30m0s 0s]", timeouts)
	}
}

// An e2fsck that runs past its timeout is killed, and the backup fails with
// errFsckTimedOut instead of a verdict on the image.
func TestBackupFsckTimeoutFailsTheBackup(t *testing.T) {
	t.Setenv("PT_GUESTFS_JAIL", "off")
	img := fsckTestImage(t)
	t0 := time.Now()
	_, err := fsckExt4CommandWithin(img, 300*time.Millisecond, "sh", "-c", "exec sleep 30", "sh", img)
	if !errors.Is(err, errFsckTimedOut) {
		t.Fatalf("err = %v, want errFsckTimedOut", err)
	}
	if took := time.Since(t0); took > 10*time.Second {
		t.Fatalf("the timed-out run took %s", took)
	}

	// Through the backup gate's own sequence.
	old, oldHook := backupFsckTimeout, guestFSRunHook
	backupFsckTimeout = 50 * time.Millisecond
	guestFSRunHook = func(guestFSTool) ([]byte, error) {
		time.Sleep(60 * time.Millisecond)
		return []byte("Pass 1: Checking inodes, blocks, and sizes\n"), exec.Command("sh", "-c", "kill -9 $$").Run()
	}
	t.Cleanup(func() { backupFsckTimeout, guestFSRunHook = old, oldHook })
	if _, err := repairBackupRootfsWith(img, fsckExt4Idle); !errors.Is(err, errFsckTimedOut) {
		t.Fatalf("repairBackupRootfsWith: %v, want errFsckTimedOut", err)
	}
}

// The sandbox.backup handler fails a timed-out check on its own terms, before
// the refusal branches: a frozen-capture refusal would record damage for the
// next cold boot (a disk-only stop and a repair) and page as real.
func TestBackupHandlerDoesNotCallAFsckTimeoutDamage(t *testing.T) {
	src := backupCaseSrc(t)
	timeout := strings.Index(src, "errors.Is(ferr, errFsckTimedOut)")
	damage := strings.Index(src, "noteRootfsDamage(")
	frozen := strings.Index(src, "frozenCaptureRefusalPrefix")
	if timeout < 0 || damage < 0 || frozen < 0 || timeout > damage || timeout > frozen {
		t.Fatalf("timeout check at %d, damage at %d, frozen refusal at %d: a timed-out check must be handled first", timeout, damage, frozen)
	}
}
