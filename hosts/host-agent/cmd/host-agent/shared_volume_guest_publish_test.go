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

// The publication script's contract is that no command touches the mount path
// before /proc/mounts has been read. It used to open with `mkdir -p -- <path>`,
// which stats the mount point: against a virtio-fs mount whose device is gone
// that stat never returns, so the attempt died on its own guard.
func TestGuestPublishScriptReadsProcMountsBeforeTouchingThePath(t *testing.T) {
	script := guestPublishScript("/mnt/shared", "ptsv-abc", "rw", true)
	scan := strings.Index(script, "/proc/mounts")
	if scan < 0 {
		t.Fatalf("script never reads /proc/mounts: %q", script)
	}
	for _, touch := range []string{"mkdir", "umount ", "mount -t virtiofs", "ls -d"} {
		at := strings.Index(script, touch)
		if at < 0 {
			t.Fatalf("script lost %q entirely: %q", touch, script)
		}
		if at < scan {
			t.Fatalf("%q runs at %d, before the /proc/mounts scan at %d — a path lookup ahead of the scan can block for ever on a degraded FUSE session: %q",
				touch, at, scan, script)
		}
	}
}

// The only command that ever touches the path while a virtio-fs mount is on it
// must be bounded. An unbounded one is the whole defect.
func TestGuestPublishScriptBoundsTheLivenessProbe(t *testing.T) {
	script := guestPublishScript("/mnt/shared", "ptsv-abc", "rw", true)
	probe := strings.Index(script, "ls -d")
	if probe < 0 {
		t.Fatal("script has no liveness probe for an existing mount")
	}
	prefix := script[:probe]
	if !strings.Contains(prefix[strings.LastIndex(prefix, "virtiofs)"):], "timeout ") {
		t.Fatalf("the liveness probe is not bounded by timeout(1): %q", script)
	}
}

// Running the generated script under a real shell against a real mount table is
// the only way to know the classification actually behaves. /proc/mounts is
// absolute, so the fixture is supplied by running the script with a working
// directory of its own and rewriting only that one path.
func runPublishScript(t *testing.T, mountTable, mountPath string) (int, string) {
	t.Helper()
	dir := t.TempDir()
	table := filepath.Join(dir, "mounts")
	if err := os.WriteFile(table, []byte(mountTable), 0o600); err != nil {
		t.Fatal(err)
	}
	// Record what the script would do to the system instead of doing it, so the
	// branch taken is observable without root or a guest.
	log := filepath.Join(dir, "acted")
	stub := func(name string) {
		p := filepath.Join(dir, name)
		body := "#!/bin/sh\necho \"" + name + " $*\" >> " + log + "\nexit 0\n"
		if err := os.WriteFile(p, []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for _, n := range []string{"mount", "umount", "mkdir", "ls"} {
		stub(n)
	}
	script := strings.ReplaceAll(guestPublishScript(mountPath, "ptsv-new", "rw", true), "/proc/mounts", table)
	cmd := exec.Command("sh", "-c", script)
	cmd.Env = append(os.Environ(), "PATH="+dir+":"+os.Getenv("PATH"))
	out, err := cmd.CombinedOutput()
	code := 0
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		code = ee.ExitCode()
	} else if err != nil {
		t.Fatalf("running script: %v (%s)", err, out)
	}
	acted, _ := os.ReadFile(log)
	return code, string(acted)
}

func TestGuestPublishScriptIsValidShell(t *testing.T) {
	for _, mode := range []string{"rw", "ro"} {
		script := guestPublishScript("/mnt/a b/shared", "ptsv-abc", mode, true)
		if out, err := exec.Command("sh", "-n", "-c", script).CombinedOutput(); err != nil {
			t.Fatalf("mode %s is not valid shell: %v (%s)\n%s", mode, err, out, script)
		}
	}
}

func TestGuestPublishScriptMountsWhenNothingIsAtThePath(t *testing.T) {
	code, acted := runPublishScript(t, "/dev/vda / ext4 rw 0 0\n", "/mnt/shared")
	if code != 0 {
		t.Fatalf("exit=%d acted=%q", code, acted)
	}
	if !strings.Contains(acted, "mount -t virtiofs ptsv-new /mnt/shared") {
		t.Fatalf("did not mount the new transport: %q", acted)
	}
}

func TestGuestPublishScriptDropsTheHeldPlaceholderThenMounts(t *testing.T) {
	table := "/dev/vda / ext4 rw 0 0\n" + juicefsHeldPlaceholderSource + " /mnt/shared tmpfs ro 0 0\n"
	code, acted := runPublishScript(t, table, "/mnt/shared")
	if code != 0 {
		t.Fatalf("exit=%d acted=%q", code, acted)
	}
	if !strings.Contains(acted, "umount /mnt/shared") || !strings.Contains(acted, "mount -t virtiofs ptsv-new /mnt/shared") {
		t.Fatalf("placeholder path did not unmount-then-mount: %q", acted)
	}
	if strings.Index(acted, "umount") > strings.Index(acted, "mount -t virtiofs") {
		t.Fatalf("mounted before dropping the placeholder: %q", acted)
	}
}

// A live mount at the path is this attachment's own earlier success: the replay
// stays idempotent and must not mount a second time.
func TestGuestPublishScriptAcceptsALiveMountWithoutRemounting(t *testing.T) {
	table := "/dev/vda / ext4 rw 0 0\nptsv-new /mnt/shared virtiofs rw 0 0\n"
	code, acted := runPublishScript(t, table, "/mnt/shared")
	if code != 0 {
		t.Fatalf("a live mount must be accepted, got exit=%d acted=%q", code, acted)
	}
	if strings.Contains(acted, "mount -t virtiofs") {
		t.Fatalf("remounted over a live mount: %q", acted)
	}
}

// The defect: a mount whose transport is gone matched the old " <path> virtiofs "
// needle and was reported as published, so every read under it blocked for ever.
// It must now be named instead.
func TestGuestPublishScriptRefusesAMountThatDoesNotAnswer(t *testing.T) {
	dir := t.TempDir()
	table := filepath.Join(dir, "mounts")
	if err := os.WriteFile(table, []byte("/dev/vda / ext4 rw 0 0\nptsv-old /mnt/shared virtiofs rw 0 0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// A stale virtio-fs mount answers no metadata request at all; `ls` on it hangs
	// until timeout(1) kills it, which is exit 124.
	for name, body := range map[string]string{
		"ls":     "#!/bin/sh\nsleep 30\n",
		"mount":  "#!/bin/sh\necho MOUNTED >&2\nexit 0\n",
		"mkdir":  "#!/bin/sh\nexit 0\n",
		"umount": "#!/bin/sh\nexit 0\n",
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	script := strings.ReplaceAll(guestPublishScript("/mnt/shared", "ptsv-new", "rw", true), "/proc/mounts", table)
	script = strings.ReplaceAll(script, "timeout 2 ls", "timeout 1 ls")
	cmd := exec.Command("sh", "-c", script)
	cmd.Env = append(os.Environ(), "PATH="+dir+":"+os.Getenv("PATH"))
	out, _ := cmd.CombinedOutput()
	code := cmd.ProcessState.ExitCode()
	if code != guestPublishExitMountUnresponsive {
		t.Fatalf("exit=%d want %d (unresponsive mount) out=%s", code, guestPublishExitMountUnresponsive, out)
	}
	if strings.Contains(string(out), "MOUNTED") {
		t.Fatalf("published over an unresponsive mount: %s", out)
	}
}

// Terminal verdicts must not be retried: the device-probe race the retry loop
// exists for reports mount(8)'s exit 32, never one of these.
func TestMountSharedVolumeInGuestDoesNotRetryTerminalGuestVerdicts(t *testing.T) {
	for _, tc := range []struct {
		name string
		exit int
		want string
	}{
		{"unresponsive mount", guestPublishExitMountUnresponsive, "does not answer"},
		{"unreadable mounts", guestPublishExitMountsUnreadable, "could not be scanned"},
		{"no timeout(1)", guestPublishExitProbeUnavailable, "no timeout(1)"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			execFn := func(string, []string, time.Duration) (any, error) {
				calls++
				return map[string]any{"exit_code": tc.exit}, nil
			}
			err := mountSharedVolumeInGuestWith(execFn, func(time.Duration) { t.Fatal("retried a terminal verdict") },
				"sbx_1", "/mnt/shared", "ptsv-new", "rw", 25, true)
			if err == nil {
				t.Fatal("a terminal verdict was reported as a successful publication")
			}
			if calls != 1 {
				t.Fatalf("calls=%d want 1", calls)
			}
			if !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("error does not say why: %v", err)
			}
			if !strings.Contains(err.Error(), "/mnt/shared") {
				t.Fatalf("error does not name the path: %v", err)
			}
		})
	}
}

// The probe race this loop exists for is still retried.
func TestMountSharedVolumeInGuestStillRetriesTheDeviceProbeRace(t *testing.T) {
	calls, sleeps := 0, 0
	execFn := func(string, []string, time.Duration) (any, error) {
		calls++
		if calls < 3 {
			return map[string]any{"exit_code": 32, "stderr": "unknown filesystem type"}, nil
		}
		return map[string]any{"exit_code": 0}, nil
	}
	if err := mountSharedVolumeInGuestWith(execFn, func(time.Duration) { sleeps++ }, "sbx_1", "/mnt/shared", "ptsv-new", "rw", 5, true); err != nil {
		t.Fatal(err)
	}
	if calls != 3 || sleeps != 2 {
		t.Fatalf("calls=%d sleeps=%d want 3/2", calls, sleeps)
	}
}
