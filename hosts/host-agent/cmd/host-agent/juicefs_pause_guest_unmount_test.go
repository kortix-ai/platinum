package main

import (
	"errors"
	"os"
	"strings"
	"testing"
	"time"
)

// THE OTHER HALF OF THE UNKNOWN-STATUS BUG, and the half that is actually
// reachable by a tenant.
//
// Replay (sandbox START) already retries a guest that produced no mount verdict.
// PAUSE (sandbox STOP) did not, and pause is where it fires: reproduced end to
// end on allen-metal 2026-09-13 11:26:53 against head 27b419bc —
//
//	cmd_01M2D8AAP1DH9YQ5ZZMWA9HNCQ sandbox.stop failed attempts=1 max_attempts=1
//	  "JuiceFS attachment vatt_… pause quiesce: guest mount absence/unmount was
//	   not confirmed: the guest produced no mount verdict"
//
// The sandbox reverted to `running` with an empty tenant-visible error and could
// never be stopped again. exit=-1 is the in-VM agent's "there is no status", not
// "the mount is still held", so one unanswered exec must not be the whole answer.
func TestPauseRetriesAGuestThatGaveNoMountVerdict(t *testing.T) {
	const path = "/mnt/shared"
	absent := "/dev/vda / ext4 rw 0 0\n"

	attempts := 0
	execFn := func(sandboxID string, cmd []string, timeout time.Duration) (any, error) {
		attempts++
		if attempts == 1 {
			// Exactly the live shape: the in-VM agent killed the command at its
			// exec timeout and has no status for it.
			return map[string]any{"exit_code": -1, "stdout": "", "stderr": "", "error": "timeout", "timed_out": true}, nil
		}
		stdout, _, code := juicefsRunGuestScript(t, cmd[2], absent)
		return map[string]any{"exit_code": code, "stdout": stdout}, nil
	}
	readied := 0
	readyFn := func(string, time.Duration) bool { readied++; return true }
	slept := time.Duration(0)

	present, err := juicefsUnmountGuestForPauseWith(execFn, readyFn, func(d time.Duration) { slept += d }, "sbx_pausing", path)
	if err != nil {
		t.Fatalf("pause failed a stop on an unknown status: %v", err)
	}
	if present {
		t.Fatal("an absent mount was reported as present")
	}
	if attempts != 2 || readied != 1 || slept != juicefsGuestPauseUnmountBackoff {
		t.Fatalf("the retry did not re-probe readiness and back off: attempts=%d ready=%d slept=%s", attempts, readied, slept)
	}
}

// The fence is unchanged. A guest that ANSWERS with a determinate refusal still
// fails the pause on the first attempt: a snapshot taken over a mount umount(8)
// refused is not a snapshot anybody should be asked to resume.
func TestPauseDoesNotRetryADeterminateRefusal(t *testing.T) {
	for _, code := range []int{82, 83, 84, 85, 86} {
		attempts := 0
		execFn := func(string, []string, time.Duration) (any, error) {
			attempts++
			return map[string]any{"exit_code": code, "stdout": "", "stderr": ""}, nil
		}
		_, err := juicefsUnmountGuestForPauseWith(execFn, func(string, time.Duration) bool { return true },
			func(time.Duration) {}, "sbx_held", "/mnt/shared")
		if err == nil {
			t.Fatalf("exit %d was accepted as a clean guest", code)
		}
		if errors.Is(err, errJuiceFSGuestUnmountIndeterminate) {
			t.Fatalf("exit %d was misclassified as an unknown status", code)
		}
		if attempts != 1 {
			t.Fatalf("exit %d was retried %d times; a determinate refusal must be final", code, attempts)
		}
	}
}

// A guest whose virtio-fs stack is wedged answers nothing, ever. The budget must
// terminate, and the error it terminates with must still be recognisable as the
// indeterminate class — that is what lets pause degrade instead of failing.
func TestPauseStopsWhenTheGuestNeverAnswersAndStaysIndeterminate(t *testing.T) {
	attempts := 0
	execFn := func(string, []string, time.Duration) (any, error) {
		attempts++
		return map[string]any{"exit_code": -1, "stdout": "", "stderr": "", "error": "timeout"}, nil
	}
	_, err := juicefsUnmountGuestForPauseWith(execFn, func(string, time.Duration) bool { return true },
		func(time.Duration) {}, "sbx_wedged", "/mnt/shared")
	if err == nil {
		t.Fatal("a guest that never answered was reported as clean")
	}
	if !errors.Is(err, errJuiceFSGuestUnmountIndeterminate) {
		t.Fatalf("the exhausted budget lost the indeterminate class: %v", err)
	}
	if attempts != juicefsGuestPauseUnmountAttempts {
		t.Fatalf("the retry budget was not respected: attempts=%d want %d", attempts, juicefsGuestPauseUnmountAttempts)
	}
}

// The whole point is which call site pause uses. Pin it, and pin that the error
// still carries %w so errors.Is survives the attachment wrapper.
func TestPauseQuiesceUsesTheRetryingGuestUnmount(t *testing.T) {
	src, err := os.ReadFile("juicefs_volumes.go")
	if err != nil {
		t.Fatal(err)
	}
	body := string(src)
	start := strings.Index(body, "func quiesceJuiceFSVolumesForPause(")
	if start < 0 {
		t.Fatal("quiesceJuiceFSVolumesForPause is gone")
	}
	end := strings.Index(body[start:], "\nfunc ")
	region := body[start:]
	if end > 0 {
		region = body[start : start+end]
	}
	if !strings.Contains(region, "juicefsUnmountGuestForPause(sandboxID, entry.state.Meta.MountPath)") {
		t.Fatal("pause quiesce no longer uses the retrying guest unmount")
	}
	if !strings.Contains(region, "pause quiesce: %w") {
		t.Fatal("pause quiesce stopped wrapping the cause; errors.Is can no longer classify it")
	}
}

// A stop that cannot get a verdict out of the guest must not be a permanent
// refusal. pause.go degrades to a DISK-ONLY stop, which is the same answer the
// D-state wedge gate already gives a guest whose I/O stack is stuck: discard the
// poisoned memory image so the next start cold-boots clean.
func TestAnIndeterminatePauseQuiesceDegradesToADiskOnlyStop(t *testing.T) {
	src, err := os.ReadFile("pause.go")
	if err != nil {
		t.Fatal(err)
	}
	body := string(src)
	start := strings.Index(body, "quiesceJuiceFSVolumesForPause(sandboxID, v)")
	if start < 0 {
		t.Fatal("the pause-time JuiceFS quiesce call is gone")
	}
	region := body[start:]
	if end := strings.Index(region, "quiesceSharedVolumesForPause"); end > 0 {
		region = region[:end]
	}
	if !strings.Contains(region, "errJuiceFSGuestUnmountIndeterminate") {
		t.Fatal("pause no longer distinguishes an unknown guest status from a determinate refusal")
	}
	if !strings.Contains(region, "stopDiskOnly(") {
		t.Fatal("an unknown guest status is still a terminal stop failure; the sandbox stays unstoppable")
	}
	// The fence: a DETERMINATE refusal must still fail the stop.
	if !strings.Contains(region, "return err") {
		t.Fatal("a determinate quiesce refusal no longer fails the pause")
	}
}
