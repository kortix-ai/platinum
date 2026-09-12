package main

import (
	"errors"
	"os"
	"strings"
	"testing"
	"time"
)

// The in-VM agent answers exit_code -1 when it has NO status for the command:
// the exec timed out and the process was killed, or the wait itself failed.
// That is not evidence about the mount, and sandbox-start replay used to turn
// it straight into `failed-start` with max_attempts=1 — a stop→start of a
// sandbox that has a JuiceFS attachment then failed permanently.
func TestReplayRetriesAGuestThatGaveNoMountVerdict(t *testing.T) {
	const path = "/mnt/shared"
	absent := "/dev/vda / ext4 rw 0 0\n"

	attempts := 0
	execFn := func(sandboxID string, cmd []string, timeout time.Duration) (any, error) {
		attempts++
		if attempts == 1 {
			// Exactly the live shape: exit -1, no transport error, no stderr.
			return map[string]any{"exit_code": -1, "stdout": "", "stderr": "", "error": "timeout"}, nil
		}
		stdout, _, code := juicefsRunGuestScript(t, cmd[2], absent)
		return map[string]any{"exit_code": code, "stdout": stdout}, nil
	}
	readied := 0
	readyFn := func(string, time.Duration) bool { readied++; return true }
	slept := time.Duration(0)
	sleepFn := func(d time.Duration) { slept += d }

	present, err := juicefsUnmountGuestForReplayWith(execFn, readyFn, sleepFn, "sbx_restored", path)
	if err != nil {
		t.Fatalf("replay failed a start on an unknown status: %v", err)
	}
	if present {
		t.Fatal("an absent mount was reported as present")
	}
	if attempts != 2 || readied != 1 || slept != juicefsGuestReplayUnmountBackoff {
		t.Fatalf("the retry did not re-probe readiness and back off: attempts=%d ready=%d slept=%s", attempts, readied, slept)
	}
}

// The guest can also fail to answer because the transport is gone. Same class,
// same treatment — and a guest that never comes back must still terminate.
func TestReplayStopsWhenTheGuestNeverAnswers(t *testing.T) {
	attempts := 0
	execFn := func(string, []string, time.Duration) (any, error) {
		attempts++
		return nil, errors.New("guest vsock unreachable")
	}
	readyFn := func(string, time.Duration) bool { return true }

	_, err := juicefsUnmountGuestForReplayWith(execFn, readyFn, func(time.Duration) {}, "sbx_dead", "/mnt/shared")
	if err == nil {
		t.Fatal("a guest that never answered was reported as clean")
	}
	if attempts != juicefsGuestReplayUnmountAttempts {
		t.Fatalf("the retry budget was not respected: attempts=%d want %d", attempts, juicefsGuestReplayUnmountAttempts)
	}

	// A guest the host can no longer see at all stops the loop early: there is
	// nothing left to ask.
	attempts = 0
	_, err = juicefsUnmountGuestForReplayWith(execFn, func(string, time.Duration) bool { return false },
		func(time.Duration) {}, "sbx_gone", "/mnt/shared")
	if err == nil {
		t.Fatal("a vanished guest was reported as clean")
	}
	if attempts != 1 {
		t.Fatalf("a vanished guest was asked %d times, want 1", attempts)
	}
}

// The fence that matters is unchanged: a guest that ANSWERS with a determinate
// refusal — umount(8) failed (84), the barrier could not be mounted (85), the
// mount table was unreadable (82) — still fails on the first attempt. Retrying
// there would risk building a second transport over a live RW one.
func TestReplayDoesNotRetryADeterminateRefusal(t *testing.T) {
	for _, code := range []int{82, 83, 84, 85, 86} {
		attempts := 0
		execFn := func(string, []string, time.Duration) (any, error) {
			attempts++
			return map[string]any{"exit_code": code, "stdout": "", "stderr": ""}, nil
		}
		_, err := juicefsUnmountGuestForReplayWith(execFn, func(string, time.Duration) bool { return true },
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

// The whole point is which call site replay uses. Pin it.
func TestSandboxStartReplayUsesTheRetryingGuestUnmount(t *testing.T) {
	src, err := os.ReadFile("juicefs_volumes.go")
	if err != nil {
		t.Fatal(err)
	}
	body := string(src)
	start := strings.Index(body, "func recoverJuiceFSVolumesForSandbox(")
	if start < 0 {
		t.Fatal("recoverJuiceFSVolumesForSandbox is gone")
	}
	end := strings.Index(body[start:], "\nfunc ")
	region := body[start:]
	if end > 0 {
		region = body[start : start+end]
	}
	if !strings.Contains(region, "juicefsUnmountGuestForReplay(sandboxID, state.Meta.MountPath)") {
		t.Fatal("sandbox-start replay no longer uses the retrying guest unmount")
	}
}
