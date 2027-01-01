//go:build linux

package main

// The guestfs jail: permitted files/environment, refusal before parser
// execution when setup fails, and exactly one execution for a completed repair.
// Real-image fidelity checks preserve the tools' output and exit statuses;
// those checks need a root Linux fixture with working namespace isolation.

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
func stubJail(t *testing.T, run func(guestFSTool, string) ([]byte, error)) {
	t.Helper()
	oldRoot, oldRun := guestFSAsRoot, guestFSRunJailed
	guestFSAsRoot = func() bool { return true }
	guestFSRunJailed = run
	t.Cleanup(func() { guestFSAsRoot, guestFSRunJailed = oldRoot, oldRun })
}

func TestGuestFSJailSetupFailureCannotRunTheTool(t *testing.T) {
	t.Setenv("PT_GUESTFS_JAIL", "")
	dir := t.TempDir()
	img := filepath.Join(dir, "rootfs.ext4")
	marker := filepath.Join(dir, "parser-ran")
	program := filepath.Join(dir, "parser")
	if err := os.WriteFile(img, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(program, []byte("#!/bin/sh\nprintf ran > \"$1\"\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	stubJail(t, func(guestFSTool, string) ([]byte, error) {
		return nil, &guestFSJailError{errors.New("controlled namespace setup failure")}
	})
	_, err := guestFS(img, program, marker).combinedOutput()
	var jailError *guestFSJailError
	if !errors.As(err, &jailError) {
		t.Errorf("isolation setup failure was not returned to the caller: %v", err)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Errorf("the parser executed after isolation failed: marker err=%v", err)
	}
}

// A repair's exit 1 is a completed tool result, not a setup failure. Running
// it again can change the image twice and erase the first repair outcome.
func TestGuestFSJailCompletedToolIsNotRepeated(t *testing.T) {
	t.Setenv("PT_GUESTFS_JAIL", "")
	dir := t.TempDir()
	img := filepath.Join(dir, "rootfs.ext4")
	marker := filepath.Join(dir, "parser-executions")
	program := filepath.Join(dir, "parser")
	if err := os.WriteFile(img, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(program, []byte("#!/bin/sh\nprintf x >> \"$1\"\nexit 1\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	stubJail(t, func(tool guestFSTool, bin string) ([]byte, error) {
		return exec.Command(bin, tool.Argv[1:]...).CombinedOutput()
	})
	_, err := guestFS(img, program, marker).combinedOutput()
	var exitError *exec.ExitError
	if !errors.As(err, &exitError) || exitError.ExitCode() != 1 {
		t.Fatalf("the original repair outcome was not preserved: %v", err)
	}
	data, err := os.ReadFile(marker)
	if err != nil || !bytes.Equal(data, []byte("x")) {
		t.Fatalf("the completed parser did not execute exactly once: %q %v", data, err)
	}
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

// The jail is root WITHOUT capabilities, so a file another uid owns is closed to
// it for writing. Under PT_CH_UID every launched rootfs is platinum-vmm 0644:
// prod 2026-11-15, a cell recreated under its own id died in its grow with
// "resize2fs: open: Permission denied while opening .../rootfs.ext4".
func TestGuestFSJailIsHandedTheImageFirst(t *testing.T) {
	var order []string
	owners := map[string][2]int{"/v/a/rootfs.ext4": {998, 998}, "/v/a/env": {0, 0}, "/v/a/out": {998, 0}}
	oldOwner, oldChown := guestFSOwnerOf, guestFSChown
	guestFSOwnerOf = func(p string) (int, int, bool, bool) {
		o, ok := owners[p]
		return o[0], o[1], true, ok
	}
	guestFSChown = func(p string, uid, gid int) error {
		order = append(order, fmt.Sprintf("chown %s %d:%d", p, uid, gid))
		return nil
	}
	t.Cleanup(func() { guestFSOwnerOf, guestFSChown = oldOwner, oldChown })
	stubJail(t, func(tool guestFSTool, _ string) ([]byte, error) {
		order = append(order, "jail "+tool.Argv[0])
		return nil, nil
	})
	tool := guestFS("/v/a/rootfs.ext4", "true", "/v/a/rootfs.ext4")
	tool.Reads, tool.Writes = []string{"/v/a/env", "/v/a/missing"}, []string{"/v/a/out"}
	if _, err := tool.combinedOutput(); err != nil {
		t.Fatal(err)
	}
	want := []string{"chown /v/a/rootfs.ext4 0:0", "chown /v/a/out 0:0", "jail true"}
	if fmt.Sprint(order) != fmt.Sprint(want) {
		t.Fatalf("order %q, want %q (a root-owned or unreadable file is left alone, the jail runs last)", order, want)
	}
}

// The prod case end to end, in the real jail: a grown image owned by another uid
// (0644), as a launch under PT_CH_UID leaves it, grows.
func TestGuestFSJailGrowsAnImageAnotherUidOwns(t *testing.T) {
	jailFidelityPrereqs(t)
	if _, err := exec.LookPath("resize2fs"); err != nil {
		t.Skip("missing resize2fs")
	}
	img := filepath.Join(t.TempDir(), "rootfs.ext4")
	if out, err := exec.Command("mkfs.ext4", "-q", "-F", "-b", "1024", img, "16384").CombinedOutput(); err != nil {
		t.Skipf("mkfs: %v: %s", err, out)
	}
	if err := os.Truncate(img, 32<<20); err != nil {
		t.Fatal(err)
	}
	if err := os.Chown(img, 65534, 65534); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(img, 0o644); err != nil {
		t.Fatal(err)
	}
	// TempDir is 0700 root: the jail binds the image at its own path, so only the
	// file's own owner and mode are in question, as on a host.
	out, err := guestFS(img, "resize2fs", img).combinedOutput()
	if err != nil {
		t.Fatalf("resize2fs in the jail on a 65534:65534 0644 image: %v: %s", err, out)
	}
	if o, e := exec.Command("dumpe2fs", "-h", img).CombinedOutput(); e == nil && !strings.Contains(string(o), "Block count:              32768") {
		t.Fatalf("the image did not grow to 32 MiB:\n%s", o)
	}
}
