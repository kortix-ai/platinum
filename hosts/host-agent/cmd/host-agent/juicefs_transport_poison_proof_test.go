package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// When the replay unmount spends its budget without a verdict, two very
// different things look identical: a guest whose virtio-fs binding is dead, and
// a healthy guest that was merely too slow to answer. The in-VM agent reports
// its own 15s exec timeout as -1, and a guest demand-faulting restored RAM under
// load returns exactly that -- so "no verdict" is NOT evidence of a wedge, and
// acting on it as though it were destroys a tenant's memory image on a blip.
//
// These tests run the real discriminator script against a fake /proc and /sys.

/** Rewrite only the two absolute prefixes, so the script's logic is exercised
 *  rather than described. */
func runPoisonScript(t *testing.T, root, mountPath string) int {
	t.Helper()
	script := juicefsGuestTransportPoisonScript(mountPath)
	script = strings.ReplaceAll(script, "/proc/", root+"/proc/")
	script = strings.ReplaceAll(script, "/sys/", root+"/sys/")
	cmd := exec.Command("/bin/sh", "-c", script)
	if err := cmd.Run(); err != nil {
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			return ee.ExitCode()
		}
		t.Fatalf("script failed to run: %v", err)
	}
	return 0
}

func poisonFixture(t *testing.T, mounts string, instances map[string][2]string) string {
	t.Helper()
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "proc"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "proc", "mounts"), []byte(mounts), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "sys", "fs", "virtiofs"), 0o755); err != nil {
		t.Fatal(err)
	}
	for name, tagAndStatus := range instances {
		dir := filepath.Join(root, "sys", "fs", "virtiofs", name)
		if err := os.MkdirAll(filepath.Join(dir, "device"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "tag"), []byte(tagAndStatus[0]), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "device", "status"), []byte(tagAndStatus[1]), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

const poisonMount = "ptsv-abc /mnt/shared virtiofs rw,relatime 0 0\n"

func TestAMountWhoseInstanceIsGoneIsProvenPoisoned(t *testing.T) {
	// The mount still names its tag, but nothing in sysfs advertises it any
	// more: the device the guest is bound to no longer exists, and only a fresh
	// kernel clears that.
	root := poisonFixture(t, poisonMount, map[string][2]string{
		"virtiofs1": {"ptsv-other", "0x0000000f"},
	})
	if code := runPoisonScript(t, root, "/mnt/shared"); code != guestPoisonExitPoisoned {
		t.Fatalf("a mount bound to a vanished instance was not proven poisoned: exit %d", code)
	}
}

func TestAMountOnADeviceThatIsNotDriverBoundIsProvenPoisoned(t *testing.T) {
	// The instance exists but its device_status does not read back the
	// driver-bound value, so the binding is dead even though the tag is there.
	for _, status := range []string{"0x00000000", "0x00000007", "0x0000000b"} {
		root := poisonFixture(t, poisonMount, map[string][2]string{
			"virtiofs1": {"ptsv-abc", status},
		})
		if code := runPoisonScript(t, root, "/mnt/shared"); code != guestPoisonExitPoisoned {
			t.Fatalf("status %s was not proven poisoned: exit %d", status, code)
		}
	}
}

// THE CASE THAT MUST NOT BE DESTROYED. A healthy device reads 0x0000000f; a
// guest that simply took too long to unmount is still bound to it.
func TestAHealthyDeviceIsNeverProvenPoisoned(t *testing.T) {
	for _, status := range []string{"0x0000000f", "0xf", "15"} {
		root := poisonFixture(t, poisonMount, map[string][2]string{
			"virtiofs1": {"ptsv-abc", status},
		})
		if code := runPoisonScript(t, root, "/mnt/shared"); code != guestPoisonExitLive {
			t.Fatalf("a healthy device (%s) was not reported live: exit %d", status, code)
		}
	}
}

func TestNothingMountedAtThePathIsNotThisFailure(t *testing.T) {
	root := poisonFixture(t, "tmpfs /mnt/shared tmpfs rw 0 0\n", map[string][2]string{
		"virtiofs1": {"ptsv-abc", "0x0000000f"},
	})
	if code := runPoisonScript(t, root, "/mnt/shared"); code != guestPoisonExitNotMounted {
		t.Fatalf("a placeholder was read as a virtio-fs binding: exit %d", code)
	}
}

func TestAnUnreadableInventoryProvesNothing(t *testing.T) {
	// No /sys/fs/virtiofs at all: the guest cannot tell us, which is not the
	// same as telling us the binding is dead.
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "proc"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "proc", "mounts"), []byte(poisonMount), 0o644); err != nil {
		t.Fatal(err)
	}
	if code := runPoisonScript(t, root, "/mnt/shared"); code != guestPoisonExitInventoryUnavailable {
		t.Fatalf("a missing inventory was turned into a verdict: exit %d", code)
	}
}

// The proof must never enter the filesystem it is diagnosing: a path lookup on
// a degraded virtio-fs mount blocks for ever, which is the hazard itself.
func TestTheProofNeverTouchesTheMountPath(t *testing.T) {
	script := juicefsGuestTransportPoisonScript("/mnt/shared")
	for _, forbidden := range []string{"stat ", "ls ", "umount", "cd ", "touch ", "timeout 5 ls"} {
		if strings.Contains(script, forbidden) {
			t.Fatalf("the proof runs %q against the path it is diagnosing", forbidden)
		}
	}
	// The path may appear only as an awk comparison against /proc/mounts.
	if strings.Count(script, "/mnt/shared") != 1 || !strings.Contains(script, "/proc/mounts") {
		t.Fatal("the proof reads the mount path somewhere other than the mount table")
	}
}

// A guest that cannot answer THIS either is a guest that cannot exec, which is
// the transient case. It must leave the verdict exactly as it was.
func TestAGuestThatCannotAnswerIsNeverProvenPoisoned(t *testing.T) {
	for name, execFn := range map[string]func(string, []string, time.Duration) (any, error){
		"transport error": func(string, []string, time.Duration) (any, error) {
			return nil, errors.New("vsock dial: connection refused")
		},
		"agent exec timeout": func(string, []string, time.Duration) (any, error) {
			return map[string]any{"exit_code": float64(-1)}, nil
		},
		"inventory unavailable": func(string, []string, time.Duration) (any, error) {
			return map[string]any{"exit_code": float64(guestPoisonExitInventoryUnavailable)}, nil
		},
		"device is live": func(string, []string, time.Duration) (any, error) {
			return map[string]any{"exit_code": float64(guestPoisonExitLive)}, nil
		},
		"nothing mounted": func(string, []string, time.Duration) (any, error) {
			return map[string]any{"exit_code": float64(guestPoisonExitNotMounted)}, nil
		},
	} {
		if juicefsGuestTransportPoisoned(execFn, "sbx_1", "/mnt/shared") {
			t.Fatalf("%s was accepted as proof of a dead binding", name)
		}
	}
	proven := func(string, []string, time.Duration) (any, error) {
		return map[string]any{"exit_code": float64(guestPoisonExitPoisoned)}, nil
	}
	if !juicefsGuestTransportPoisoned(proven, "sbx_1", "/mnt/shared") {
		t.Fatal("the proven-dead verdict was not accepted")
	}
}

// And the wiring: only the replay side, only once the budget is spent, and the
// indeterminate verdict survives whenever the proof does not fire.
func TestTheProofOnlyRunsWhereAPoisonedVerdictHasSomewhereToGo(t *testing.T) {
	body := funcBody(t, readSource(t, "juicefs_volumes.go"), "func juicefsUnmountGuestRetryingUnknownStatus(")
	if !strings.Contains(body, "if backendDead && juicefsGuestTransportPoisoned(execFn, sandboxID, mountPath)") {
		t.Fatal("the proof is not gated on the replay side's known-dead backend")
	}
	budget := body[strings.Index(body, "if attempt >= attempts {"):]
	if !strings.Contains(budget[:strings.Index(budget, "return false, err")], "juicefsGuestTransportPoisoned(") {
		t.Fatal("the proof does not run at the exhausted budget, where the verdict would otherwise be silence")
	}
	if !strings.Contains(body, "errJuiceFSTransportPoisoned") {
		t.Fatal("a proven dead binding is not reported as the poisoned-transport class the start path already handles")
	}
}

// AN ENTRY WE CANNOT READ IS NOT AN ENTRY THAT DOES NOT MATCH.
//
// The scan skipped an unreadable tag and then let "nothing matched" stand as
// proof the device was gone -- on an inventory that was never fully read. That
// verdict discards the tenant's memory image, so a permissions or I/O failure
// on one sysfs file was enough to lose a running sandbox's state. Exactly the
// inference this proof exists to prevent, in the proof itself.
func TestAnUnreadableInstanceIsUnknownNotPoisoned(t *testing.T) {
	root := poisonFixture(t, poisonMount, map[string][2]string{
		"virtiofs1": {"ptsv-abc", "0x0000000f"},
	})
	if code := runPoisonScript(t, root, "/mnt/shared"); code != guestPoisonExitLive {
		t.Fatalf("precondition: the healthy fixture reported %d", code)
	}
	// Change nothing but the readability of the tag.
	if err := os.Chmod(filepath.Join(root, "sys", "fs", "virtiofs", "virtiofs1", "tag"), 0o000); err != nil {
		t.Fatal(err)
	}
	code := runPoisonScript(t, root, "/mnt/shared")
	if code == guestPoisonExitPoisoned {
		t.Fatal("an unreadable tag was reported as proven poisoned, which discards the memory image")
	}
	if code != guestPoisonExitInventoryUnavailable {
		t.Fatalf("an unreadable tag reported %d; want inventory-unavailable", code)
	}
}

// An unreadable entry belonging to a DIFFERENT device is just as disqualifying:
// the scan cannot know it was not the one it was looking for.
func TestAnUnreadableSiblingAlsoStopsTheProof(t *testing.T) {
	root := poisonFixture(t, poisonMount, map[string][2]string{
		"virtiofs1": {"ptsv-other", "0x0000000f"},
		"virtiofs2": {"ptsv-abc", "0x00000000"},
	})
	// Without the sibling this is a clean poisoned verdict.
	if code := runPoisonScript(t, root, "/mnt/shared"); code != guestPoisonExitPoisoned {
		t.Fatalf("precondition: the dead-device fixture reported %d", code)
	}
	if err := os.Chmod(filepath.Join(root, "sys", "fs", "virtiofs", "virtiofs1", "tag"), 0o000); err != nil {
		t.Fatal(err)
	}
	if code := runPoisonScript(t, root, "/mnt/shared"); code != guestPoisonExitInventoryUnavailable {
		t.Fatalf("an unreadable sibling still produced verdict %d", code)
	}
}

// A device removed mid-scan IS genuinely absent, so a vanished entry is skipped
// rather than turned into "we cannot tell" -- otherwise an ordinary hot-unplug
// elsewhere in the guest would block every diagnosis.
func TestAVanishedEntryIsSkippedNotFatal(t *testing.T) {
	root := poisonFixture(t, poisonMount, map[string][2]string{
		"virtiofs1": {"ptsv-abc", "0x0000000f"},
	})
	gone := filepath.Join(root, "sys", "fs", "virtiofs", "virtiofs0")
	if err := os.MkdirAll(gone, 0o755); err != nil {
		t.Fatal(err)
	}
	// A directory with no tag file at all, as a removed instance leaves behind.
	if code := runPoisonScript(t, root, "/mnt/shared"); code != guestPoisonExitLive {
		t.Fatalf("a vanished entry blocked the diagnosis: exit %d", code)
	}
}
