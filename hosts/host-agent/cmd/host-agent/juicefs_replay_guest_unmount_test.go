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

	present, err := juicefsUnmountGuestForReplayWith(execFn, readyFn, sleepFn, "sbx_restored", path, false)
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

	_, err := juicefsUnmountGuestForReplayWith(execFn, readyFn, func(time.Duration) {}, "sbx_dead", "/mnt/shared", false)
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
		func(time.Duration) {}, "sbx_gone", "/mnt/shared", false)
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
			func(time.Duration) {}, "sbx_held", "/mnt/shared", false)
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
	if !strings.Contains(region, "juicefsUnmountGuestForReplay(sandboxID, state.Meta.MountPath, juicefsGuestTransportBackendDead(state))") {
		t.Fatal("sandbox-start replay no longer uses the retrying guest unmount")
	}
}

// The guest cannot answer at all while the kernel is blocked talking to a
// virtio-fs server that is gone. `sync` and an ordinary `umount(2)` both make
// that round trip, so on a restored guest whose backing daemon died with the
// previous boot they never return — which is what the in-VM agent reported as
// exit=-1 on every attempt, and what sandbox start read as "still held".
func TestADeadTransportIsDetachedWithoutTalkingToIt(t *testing.T) {
	const path = "/mnt/shared"
	live := juicefsGuestUnmountScript(path, false)
	dead := juicefsGuestUnmountScript(path, true)

	if !strings.Contains(live, "sync; umount "+shellQuote(path)) {
		t.Fatalf("a live backend must still be flushed and unmounted normally: %s", live)
	}
	if strings.Contains(dead, "sync") {
		t.Fatalf("a dead backend was still asked to flush: %s", dead)
	}
	if !strings.Contains(dead, "umount -l "+shellQuote(path)) {
		t.Fatalf("a dead backend was not detached lazily: %s", dead)
	}
	// The barrier is NOT optional in either mode: without it the path falls
	// back to the sandbox's own root disk and guest writes are silently lost.
	for _, script := range []string{live, dead} {
		if !strings.Contains(script, juicefsHeldPlaceholderSource) || !strings.Contains(script, "exit 85") {
			t.Fatalf("the unwritable placeholder is missing: %s", script)
		}
		for _, code := range []string{"exit 82", "exit 84", "exit 86"} {
			if !strings.Contains(script, code) {
				t.Fatalf("%q is gone, so a failure would be indistinguishable: %s", code, script)
			}
		}
	}
}

// Which mode replay picks is decided from evidence the host already holds, and
// PROOF of death is required — never an inference from a read error.
func TestTheTeardownModeIsChosenFromProofNotGuesswork(t *testing.T) {
	// No recorded daemon at all: nothing can be serving the mount.
	if !juicefsGuestTransportBackendDead(juicefsAttachmentState{}) {
		t.Fatal("an attachment with no recorded daemon was treated as live")
	}
	// A recorded daemon that is unquestionably alive — this test process,
	// with its real start ticks — must NOT be read as dead.
	start, err := sharedVolumeProcStartTicks(os.Getpid())
	if err != nil {
		t.Fatal(err)
	}
	if juicefsGuestTransportBackendDead(juicefsAttachmentState{VirtiofsPID: os.Getpid(), VirtiofsStart: start}) {
		t.Fatal("a live recorded daemon was treated as dead")
	}
	// A recorded identity whose process is long gone IS proof of death.
	if !juicefsGuestTransportBackendDead(juicefsAttachmentState{VirtiofsPID: 0x7ffffff0, VirtiofsStart: start}) {
		t.Fatal("a vanished daemon was not recognised as dead")
	}
}

// A RESTORED Cloud Hypervisor reports a hot-plugged fs device differently from
// a running one: `config.fs` comes back empty while the device tree still
// carries the node, and the identifier registry `add-fs` consults is the
// registry the device tree reflects. The stale-device probe was therefore blind
// exactly on the resume path, no remove-device was issued, and the rebuilt
// attachment's add-fs was rejected:
//
//	DeviceManager(IdentifierNotUnique("ptsv-…"))
//
// Reproduced on hardware: the CH journal shows VmInfo then VmAddFs with no
// VmRemoveDevice between them, and sandbox start failed permanently.
func TestARestoredHotPluggedDeviceIsStillSeenAsTaken(t *testing.T) {
	oldInfo := juicefsCHInfo
	t.Cleanup(func() { juicefsCHInfo = oldInfo })
	tag := sharedVolumeTag("att_restored")

	// Exactly what a restored VM answers: no fs in the running config, the
	// node still in the device tree.
	juicefsCHInfo = func(string) ([]byte, error) {
		return []byte(`{"config":{"fs":[]},"device_tree":{"` + tag + `":{},"_virtio-pci-` + tag + `":{},"_disk0":{}}}`), nil
	}
	present, err := juicefsCHDevicePresent("api", "att_restored")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !present {
		t.Fatal("a restored hot-plugged device was reported absent; add-fs would then be rejected as a duplicate id")
	}

	// A running VM is unchanged: the tag is in the config and that still counts.
	juicefsCHInfo = func(string) ([]byte, error) {
		return []byte(`{"config":{"fs":[{"tag":"` + tag + `"}]},"device_tree":{"_disk0":{}}}`), nil
	}
	if present, err = juicefsCHDevicePresent("api", "att_restored"); err != nil || !present {
		t.Fatalf("a configured device stopped being seen: present=%v err=%v", present, err)
	}

	// And a VM that genuinely has neither is still absent — the probe must not
	// become unconditionally true.
	juicefsCHInfo = func(string) ([]byte, error) {
		return []byte(`{"config":{"fs":[]},"device_tree":{"_disk0":{},"_net1":{}}}`), nil
	}
	if present, err = juicefsCHDevicePresent("api", "att_restored"); err != nil || present {
		t.Fatalf("a clean VM was reported as holding the identifier: present=%v err=%v", present, err)
	}
}
