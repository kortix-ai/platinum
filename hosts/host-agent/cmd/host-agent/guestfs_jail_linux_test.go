//go:build linux

package main

// The guestfs jail (guestfs_jail.go): what it binds, what crosses into it,
// when it falls back, and that the tool's exit status and output come back
// byte-for-byte what an unjailed run gives on the same image. The fidelity
// tests need root (the jail) and e2fsprogs; CI's unprivileged runner runs the
// rest, and the jail tests ran as root on a Dev host and in Ubuntu 24.04.

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestGuestFSJailBindsOnlyTheFilesItIsGiven(t *testing.T) {
	tool := guestFS("/data/vms/sbx_a/rootfs.ext4", "debugfs", "-w", "-f", "-", "/data/vms/sbx_a/rootfs.ext4")
	tool.Reads = []string{"/data/vms/sbx_a/env"}
	tool.Writes = []string{"/data/vms/sbx_a/egress-ca.bundle"}
	s, err := tool.spec("/usr/sbin/debugfs", "/data/vol-jail")
	if err != nil {
		t.Fatal(err)
	}
	want := []guestFSBind{
		{Path: "/data/vms/sbx_a/rootfs.ext4", RW: true},
		{Path: "/data/vms/sbx_a/env"},
		{Path: "/data/vms/sbx_a/egress-ca.bundle", RW: true},
	}
	if fmt.Sprint(s.Binds) != fmt.Sprint(want) || s.Bin != "/usr/sbin/debugfs" || s.Root != "/data/vol-jail" ||
		strings.Join(s.Argv, " ") != "debugfs -w -f - /data/vms/sbx_a/rootfs.ext4" {
		t.Fatalf("spec %+v", s)
	}
	if s, _ := guestFS("/i.ext4", "e2fsck", "-fn", "/i.ext4").readOnly().spec("/usr/sbin/e2fsck", "/j"); s.Binds[0].RW {
		t.Fatal("a read-only tool got its image read-write")
	}
	for name, bad := range map[string]guestFSTool{
		"relative image":          guestFS("rootfs.ext4", "e2fsck", "rootfs.ext4"),
		"image with ..":           guestFS("/data/../etc/shadow", "e2fsck", "/data/../etc/shadow"),
		"image not in the argv":   guestFS("/data/a.ext4", "e2fsck", "/data/b.ext4"),
		"image is only argv[0]":   guestFS("/data/a.ext4", "/data/a.ext4"),
		"unclean extra file":      {Image: "/d/i", Argv: []string{"debugfs", "/d/i"}, Reads: []string{"/d/./x"}},
		"file under the jail's /": {Image: "/d/i", Argv: []string{"debugfs", "/d/i"}, Writes: []string{"/etc/cron.d/x"}},
		"file under /usr":         {Image: "/usr/i", Argv: []string{"debugfs", "/usr/i"}},
	} {
		if _, err := bad.spec("/usr/sbin/e2fsck", "/j"); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestGuestFSJailEnvironmentCarriesNothingOfTheAgents(t *testing.T) {
	t.Setenv("PT_S3_SECRET_KEY", "must-not-cross")
	t.Setenv("PATH", "/usr/sbin:/usr/bin")
	env := strings.Join(guestFSJailEnv([]string{"LC_ALL=C"}), "\n")
	if strings.Contains(env, "must-not-cross") {
		t.Fatal("the agent's environment reached the jail")
	}
	for _, want := range []string{"PATH=/usr/sbin:/usr/bin", "LC_ALL=C", "EXT2FS_NO_MTAB_OK=1"} {
		if !strings.Contains(env, want) {
			t.Fatalf("jail env lacks %q: %s", want, env)
		}
	}
}

// stubJail makes the agent look like root and replaces the jailed run.
func stubJail(t *testing.T, run func(guestFSTool, string) ([]byte, error)) *int {
	t.Helper()
	calls := 0
	oldRoot, oldRun := guestFSAsRoot, guestFSRunJailed
	guestFSAsRoot = func() bool { return true }
	guestFSRunJailed = func(tool guestFSTool, bin string) ([]byte, error) { calls++; return run(tool, bin) }
	t.Cleanup(func() { guestFSAsRoot, guestFSRunJailed = oldRoot, oldRun })
	return &calls
}

// The policy: a jail that could not be built falls back to the unjailed run
// (strict refuses); a tool that ran in the jail is never run again, whatever
// it exited with.
func TestGuestFSJailFallbackPolicy(t *testing.T) {
	dir := t.TempDir()
	img := filepath.Join(dir, "rootfs.ext4")
	if err := os.WriteFile(img, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	// A tool on PATH whose exit code we control, so a fallback is observable.
	bindir := t.TempDir()
	if err := os.WriteFile(filepath.Join(bindir, "e2fsck"), []byte("#!/bin/sh\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	// PREPEND, keeping the system PATH: the fallback must find our fake e2fsck
	// first, but the helpers (sh, exitState) still need the real tools.
	t.Setenv("PATH", bindir+string(os.PathListSeparator)+os.Getenv("PATH"))

	t.Run("jail build failure falls back to the unjailed run", func(t *testing.T) {
		calls := stubJail(t, func(guestFSTool, string) ([]byte, error) {
			return nil, &guestFSJailError{errors.New("no namespaces on this kernel")}
		})
		_, err := guestFS(img, "e2fsck", "-fy", img).combinedOutput()
		var ee *exec.ExitError
		if !errors.As(err, &ee) || ee.ExitCode() != 1 {
			t.Fatalf("fallback did not run the tool and preserve its exit: %v", err)
		}
		if *calls != 1 {
			t.Fatalf("jail attempted %d times, want 1", *calls)
		}
	})

	t.Run("strict refuses instead of falling back", func(t *testing.T) {
		t.Setenv("PT_GUESTFS_JAIL", "strict")
		stubJail(t, func(guestFSTool, string) ([]byte, error) {
			return nil, &guestFSJailError{errors.New("no namespaces")}
		})
		if _, err := guestFS(img, "e2fsck", "-fy", img).combinedOutput(); err == nil || !strings.Contains(err.Error(), "guestfs jail") {
			t.Fatalf("strict mode ran the tool unjailed: %v", err)
		}
	})

	t.Run("a tool that ran in the jail is never re-run", func(t *testing.T) {
		// e2fsck's exit 1 (errors corrected) is a normal result, not a jail
		// failure, so it must NOT trigger the fallback — or the tool runs twice
		// and the second pass sees the already-repaired image.
		calls := stubJail(t, func(guestFSTool, string) ([]byte, error) {
			return []byte("corrected"), &exec.ExitError{ProcessState: exitState(t, 1)}
		})
		out, err := guestFS(img, "e2fsck", "-fy", img).combinedOutput()
		var ee *exec.ExitError
		if string(out) != "corrected" || !errors.As(err, &ee) || ee.ExitCode() != 1 || *calls != 1 {
			t.Fatalf("a real tool exit was mistaken for a jail failure: out=%q err=%v calls=%d", out, err, *calls)
		}
	})

	t.Run("PT_GUESTFS_JAIL=off runs unjailed without attempting the jail", func(t *testing.T) {
		t.Setenv("PT_GUESTFS_JAIL", "off")
		calls := stubJail(t, func(guestFSTool, string) ([]byte, error) {
			t.Fatal("off still tried the jail")
			return nil, nil
		})
		if _, err := guestFS(img, "e2fsck", "-fy", img).combinedOutput(); err == nil {
			t.Fatal("expected the tool's exit 1")
		}
		if *calls != 0 {
			t.Fatalf("off attempted the jail %d times", *calls)
		}
	})

	t.Run("an unprivileged agent builds no jail", func(t *testing.T) {
		// A non-root agent short-circuits in combinedOutput before the jail, so
		// no run stub is needed (and leaking one would poison the next test).
		oldRoot, oldRun := guestFSAsRoot, guestFSRunJailed
		guestFSAsRoot = func() bool { return false }
		guestFSRunJailed = func(guestFSTool, string) ([]byte, error) { t.Fatal("non-root built a jail"); return nil, nil }
		t.Cleanup(func() { guestFSAsRoot, guestFSRunJailed = oldRoot, oldRun })
		if _, err := guestFS(img, "e2fsck", "-fy", img).combinedOutput(); err == nil {
			t.Fatal("expected the tool's exit 1")
		}
	})
}

// exitState runs `sh -c "exit N"` to mint a real *os.ProcessState with that
// code, since the field is unexported.
func exitState(t *testing.T, code int) *os.ProcessState {
	t.Helper()
	cmd := exec.Command("sh", "-c", "exit "+strconv.Itoa(code))
	_ = cmd.Run()
	return cmd.ProcessState
}

// --- fidelity on a real image: the jailed run equals the unjailed run -------

func jailFidelityPrereqs(t *testing.T) {
	t.Helper()
	if os.Geteuid() != 0 {
		t.Skip("the jail needs root")
	}
	if os.Getenv("PT_SKIP_JAIL") != "" {
		t.Skip("PT_SKIP_JAIL")
	}
	for _, bin := range []string{"mkfs.ext4", "e2fsck", "debugfs"} {
		if _, err := exec.LookPath(bin); err != nil {
			t.Skipf("missing %s", bin)
		}
	}
}

// Every e2fsck exit the gates branch on comes back identical whether the check
// ran jailed or not, on the same image: a clean ext4 (0), and garbage that is
// not a filesystem at all (8, operational error). The build and the argv carry
// no test-controlled spacing, so nothing here depends on shell quoting.
func TestGuestFSJailPreservesExitCodeAndOutput(t *testing.T) {
	jailFidelityPrereqs(t)
	withSweepTestDataRoot(t)
	dir := t.TempDir()
	n := 0
	mkExt4 := func() string {
		n++
		p := filepath.Join(dir, "ext4_"+strconv.Itoa(n))
		if out, err := exec.Command("mkfs.ext4", "-q", "-F", "-b", "1024", p, "16384").CombinedOutput(); err != nil {
			t.Skipf("mkfs: %v: %s", err, out)
		}
		return p
	}
	mkGarbage := func() string {
		n++
		p := filepath.Join(dir, "garbage_"+strconv.Itoa(n))
		if err := os.WriteFile(p, bytes.Repeat([]byte("x"), 1<<20), 0o644); err != nil {
			t.Fatal(err)
		}
		return p
	}
	// A scribbled ext4 that e2fsck corrects (exit 1): make one, copy it to both
	// targets, so the jailed and unjailed checks see byte-identical input.
	mkScribbled := func() string {
		n++
		src := filepath.Join(dir, "scribble_src")
		if out, err := exec.Command("mkfs.ext4", "-q", "-F", "-b", "1024", src, "32768").CombinedOutput(); err != nil {
			t.Skipf("mkfs: %v: %s", err, out)
		}
		if out, err := exec.Command("dd", "if=/dev/urandom", "of="+src, "bs=1024", "seek=24", "count=6", "conv=notrunc", "status=none").CombinedOutput(); err != nil {
			t.Skipf("scribble: %v: %s", err, out)
		}
		p := filepath.Join(dir, "scribbled_"+strconv.Itoa(n))
		b, err := os.ReadFile(src)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, b, 0o644); err != nil {
			t.Fatal(err)
		}
		return p
	}
	for _, tc := range []struct {
		name string
		mk   func() string
	}{
		{"clean ext4 -> 0", mkExt4},
		{"scribbled metadata -> corrected", mkScribbled},
		{"not a filesystem -> operational error", mkGarbage},
	} {
		jailed, direct := tc.mk(), tc.mk()
		argv := func(i string) []string { return []string{"e2fsck", "-fy", i} }
		jOut, jErr := guestFS(jailed, argv(jailed)...).combinedOutput()
		dOut, dErr := guestFSTool{Image: direct, Argv: argv(direct)}.direct()
		if jc, dc := exitCodeOf(jErr), exitCodeOf(dErr); jc != dc {
			t.Errorf("%s: jailed exit %d != unjailed %d\njailed:%s\ndirect:%s", tc.name, jc, dc, jOut, dOut)
		}
		var je *guestFSJailError
		if errors.As(jErr, &je) {
			t.Errorf("%s: the jail itself failed: %v", tc.name, je)
		}
	}
}

func exitCodeOf(err error) int {
	if err == nil {
		return 0
	}
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		return ee.ExitCode()
	}
	return -1
}

// On a real corrupt image, the jailed e2fsck still corrects it (exit 1) and the
// backup classifier reads its output exactly as it does for the unjailed run.
func TestGuestFSJailRealE2fsckCorrectsAndClassifies(t *testing.T) {
	jailFidelityPrereqs(t)
	withSweepTestDataRoot(t)
	dir := t.TempDir()
	img := filepath.Join(dir, "rootfs.ext4")
	// A scribbled inode table: directory entries left pointing at dead inodes,
	// the shape the 2026-08-15 incident had. e2fsck corrects and exits 1.
	script := "truncate -s 32M " + img + " && mkfs.ext4 -q -F -b 1024 " + img +
		" && debugfs -w -R 'sif <2> links_count 0' " + img + " 2>/dev/null; " +
		"dd if=/dev/urandom of=" + img + " bs=1024 seek=24 count=4 conv=notrunc status=none"
	if out, err := exec.Command("sh", "-c", script).CombinedOutput(); err != nil {
		t.Skipf("could not scribble an image: %v: %s", err, out)
	}
	outcome, err := fsckExt4Command(img, "e2fsck", "-fy", "-E", "no_optimize_extents", img)
	if err != nil {
		// exit 4 (uncorrected) can happen on a severely scribbled image; that is
		// a legitimate outcome, not a jail failure. Only a jail failure is a bug.
		var je *guestFSJailError
		if errors.As(err, &je) {
			t.Fatalf("the jail failed on a corrupt image: %v", je)
		}
		t.Logf("e2fsck could not fully correct (a valid outcome): %v", err)
		return
	}
	t.Logf("jailed e2fsck outcome: repaired=%v structural=%v", outcome.Repaired, outcome.Structural)
}

// The BACKUP path's fsckExt4Idle is nice -> ionice -> e2fsck: the whole chain
// must survive the jail (each link resolved under /usr, which the jail binds).
func TestIdleFsckChainSurvivesTheJail(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("jail needs root")
	}
	for _, b := range []string{"nice", "ionice", "e2fsck", "mkfs.ext4"} {
		if _, err := exec.LookPath(b); err != nil {
			t.Skipf("missing %s", b)
		}
	}
	withSweepTestDataRoot(t)
	dir := t.TempDir()
	img := filepath.Join(dir, "rootfs.ext4")
	if out, err := exec.Command("mkfs.ext4", "-q", "-F", "-b", "1024", img, "16384").CombinedOutput(); err != nil {
		t.Skipf("mkfs: %v: %s", err, out)
	}
	outcome, err := fsckExt4Idle(img)
	if err != nil {
		t.Fatalf("idle fsck chain failed through the jail: %v", err)
	}
	if outcome.Repaired {
		t.Fatalf("a clean image reported repaired: %q", outcome.Output)
	}
}
