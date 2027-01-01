package main

import (
	"errors"
	"strings"
	"testing"
	"time"
)

// A disk-copy clone cold-boots its snapshot's disk; a transient CH virtio/vsock
// activation miss leaves the guest unreachable for the whole ready timeout.
// sandbox.clone must relaunch the clone on the same staged deadlines as
// sandbox.create and succeed once a fresh launch answers.
func TestCloneGuestBootRelaunchesOnVsockTimeout(t *testing.T) {
	oldRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = oldRoot })
	t.Setenv("PT_GUEST_READY_TIMEOUT_S", "")
	const id = "sbx_clone_boot_retry"

	launches := 0
	var deadlines []time.Duration
	ip, ready, err := launchCloneAndWaitReady(id,
		func() (string, error) {
			launches++
			if !isBootRetrying(id) {
				t.Fatal("clone boot is not marked retrying while its attempts run")
			}
			return "10.0.0.31", nil
		},
		func(gotID string, deadline time.Duration) bool {
			if gotID != id {
				t.Fatalf("waited on %q, want %q", gotID, id)
			}
			if !isBootRetrying(id) {
				t.Fatal("clone boot is not marked retrying while it waits for the guest")
			}
			deadlines = append(deadlines, deadline)
			return len(deadlines) == 3
		})
	if err != nil || !ready || ip != "10.0.0.31" {
		t.Fatalf("launchCloneAndWaitReady = %q, ready=%v, %v; want ready on attempt 3", ip, ready, err)
	}
	if launches != 3 {
		t.Fatalf("launched %d times, want 3 (a timeout must relaunch the clone)", launches)
	}
	want := coldBootAttemptDeadlines()
	if len(deadlines) != 3 || deadlines[0] != want[0] || deadlines[1] != want[1] || deadlines[2] != want[2] {
		t.Fatalf("attempt deadlines = %v, want the first three of %v", deadlines, want)
	}
	if isBootRetrying(id) {
		t.Fatal("clone boot still marked retrying after it finished")
	}
}

// When every attempt times out, the clone fails after the staged schedule and
// leaves no retrying flag behind.
func TestCloneGuestBootFailsAfterAllAttempts(t *testing.T) {
	oldRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = oldRoot })
	t.Setenv("PT_GUEST_READY_TIMEOUT_S", "")
	const id = "sbx_clone_boot_exhausted"

	launches := 0
	var deadlines []time.Duration
	ip, ready, err := launchCloneAndWaitReady(id,
		func() (string, error) {
			launches++
			return "10.0.0.32", nil
		},
		func(string, time.Duration) bool {
			deadlines = append(deadlines, time.Duration(launches))
			return false
		})
	if err != nil || ready || ip != "10.0.0.32" {
		t.Fatalf("launchCloneAndWaitReady = %q, ready=%v, %v; want not ready after all attempts", ip, ready, err)
	}
	want := coldBootAttemptDeadlines()
	if launches != len(want) || len(deadlines) != len(want) {
		t.Fatalf("launched %d times, %d waits; want %d", launches, len(deadlines), len(want))
	}
	if isBootRetrying(id) {
		t.Fatal("clone boot still marked retrying after it failed")
	}
}

// A launch error (bad snapshot, refused TAP) is not a vsock stall: relaunching
// the same inputs cannot clear it, so it fails on the first attempt.
func TestCloneGuestBootDoesNotRelaunchLaunchError(t *testing.T) {
	oldRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = oldRoot })
	t.Setenv("PT_GUEST_READY_TIMEOUT_S", "")
	const id = "sbx_clone_boot_launch_err"

	launches := 0
	boom := errors.New("clone rootfs: no space")
	_, ready, err := launchCloneAndWaitReady(id,
		func() (string, error) {
			launches++
			return "", boom
		},
		func(string, time.Duration) bool {
			t.Fatal("waited for a guest whose launch failed")
			return false
		})
	if !errors.Is(err, boom) || ready || launches != 1 {
		t.Fatalf("launchCloneAndWaitReady = ready=%v, %v, launched %d; want the launch error after 1 attempt", ready, err, launches)
	}
	if isBootRetrying(id) {
		t.Fatal("clone boot still marked retrying after the launch error")
	}
}

// The clone handler must go through the retry helper, not a single wait.
func TestSandboxCloneUsesBootRetry(t *testing.T) {
	main := readSource(t, "main.go")
	i := strings.Index(main, `case "sandbox.clone":`)
	if i < 0 {
		t.Fatal("sandbox.clone case not found in main.go")
	}
	j := strings.Index(main[i:], `case "sandbox.archive"`)
	if j < 0 {
		t.Fatal("sandbox.archive case not found after sandbox.clone in main.go")
	}
	clone := main[i : i+j]
	if !strings.Contains(clone, "launchCloneAndWaitReady(p.SandboxID") {
		t.Fatal("sandbox.clone must boot the clone through launchCloneAndWaitReady")
	}
	if strings.Contains(clone, "waitForGuestReady(p.SandboxID, guestReadyTimeout())") {
		t.Fatal("sandbox.clone still waits once for the full ready timeout without relaunching")
	}
}
