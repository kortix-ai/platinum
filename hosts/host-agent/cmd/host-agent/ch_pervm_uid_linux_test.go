//go:build linux

package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func skipNoACL(t *testing.T, err error) {
	t.Helper()
	if errors.Is(err, unix.EOPNOTSUPP) || errors.Is(err, unix.ENOTSUP) {
		t.Skipf("no POSIX ACLs on this test filesystem: %v", err)
	}
}

// The real xattr round trip: a named entry is stored, the mode's group bits
// become the mask, and revoking the last entry gives the plain mode back.
func TestACLOnARealFile(t *testing.T) {
	dir := t.TempDir()
	f := filepath.Join(dir, "memory-ranges")
	if err := os.WriteFile(f, []byte("ram"), 0o600); err != nil {
		t.Fatal(err)
	}
	a, err := aclRead(f)
	if err != nil {
		t.Fatal(err)
	}
	err = aclWrite(f, a.withUser(chPerVMUIDBase+1, aclPermR))
	skipNoACL(t, err)
	if err != nil {
		t.Fatal(err)
	}
	b, err := aclRead(f)
	if err != nil || b.effectiveUserPerm(chPerVMUIDBase+1) != aclPermR {
		t.Fatalf("read back %+v %v", b, err)
	}
	if fi, _ := os.Stat(f); fi.Mode().Perm() != 0o640 {
		t.Fatalf("mode with a mask of r: %o, want 0640", fi.Mode().Perm())
	}
	if err := aclWrite(f, b.withoutUser(chPerVMUIDBase+1)); err != nil {
		t.Fatal(err)
	}
	if _, err := unix.Lgetxattr(f, aclXattrName, make([]byte, 64)); !errors.Is(err, unix.ENODATA) {
		t.Fatalf("the last revoke must remove the xattr, got %v", err)
	}
	if fi, _ := os.Stat(f); fi.Mode().Perm() != 0o600 {
		t.Fatalf("mode after revoke %o, want 0600", fi.Mode().Perm())
	}
	// A locked source dir with one traverse entry is 0710 on disk.
	d := filepath.Join(dir, "tpl")
	_ = os.Mkdir(d, 0o755)
	if err := chACLGrant(d, chPerVMUIDBase+2, aclPermX, true); err != nil {
		t.Fatal(err)
	}
	if fi, _ := os.Stat(d); fi.Mode().Perm() != 0o710 {
		t.Fatalf("locked dir mode %o, want 0710", fi.Mode().Perm())
	}
	if chUIDRevokeACL(d, func(id int) bool { return id == chPerVMUIDBase+2 }); true {
		if fi, _ := os.Stat(d); fi.Mode().Perm() != 0o700 {
			t.Fatalf("dir after revoke %o, want 0700", fi.Mode().Perm())
		}
	}
	// Never on a symlink.
	l := filepath.Join(dir, "link")
	_ = os.Symlink(f, l)
	if _, err := aclRead(l); err == nil {
		t.Fatal("aclRead followed a symlink")
	}
}

// THE REAL THING, as root: two VMs' uids, real chown and real ACLs, and the
// kernel's own DAC decides. Run on a host:
//
//	sudo ./host-agent.test -test.run 'TestCHPerVMRealDAC' -test.v
func TestCHPerVMRealDACIsolation(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root (the kernel's DAC between real uids)")
	}
	setpriv, err := exec.LookPath("setpriv")
	if err != nil {
		t.Skip("no setpriv")
	}
	prevData, prevState, prevUsed, prevAlloc := dataRoot, chPerVMStateDir, chPerVMUsedMarker, chUIDs
	prevScan, prevNow, prevGroups := chUIDProcScan, chUIDNow, chPerVMGroups
	t.Cleanup(func() {
		dataRoot, chPerVMStateDir, chPerVMUsedMarker, chUIDs = prevData, prevState, prevUsed, prevAlloc
		chUIDProcScan, chUIDNow, chPerVMGroups = prevScan, prevNow, prevGroups
	})
	base := t.TempDir()
	for p := base; p != "/" && p != os.TempDir(); p = filepath.Dir(p) {
		_ = os.Chmod(p, 0o755) // t.TempDir is 0700: let other uids reach the test data root
	}
	dataRoot = filepath.Join(base, "data")
	chPerVMStateDir = filepath.Join(base, "run")
	chPerVMUsedMarker = filepath.Join(base, "used")
	chUIDs = newCHUIDAllocator()
	now := time.Now()
	chUIDNow = func() time.Time { return now }
	chPerVMGroups = func() []int { return nil }
	live := map[int][]chUIDProc{}
	chUIDProcScan = func() (map[int][]chUIDProc, bool) { return live, true }
	t.Setenv(chUIDPerVMEnv, "1")

	write := func(p, s string) {
		_ = os.MkdirAll(filepath.Dir(p), 0o755)
		if err := os.WriteFile(p, []byte(s), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	coldJail := func(sbx string) []string {
		j := jailDirFor(sbx)
		write(filepath.Join(j, "rootfs.ext4"), "disk of "+sbx)
		return []string{"--api-socket", filepath.Join(j, "api.sock"), "--disk", "path=" + filepath.Join(j, "rootfs.ext4")}
	}
	tpl := filepath.Join(dataRoot, "snapshot-templates", "tpl")
	for _, f := range []string{"state.json", "memory-ranges", "config.json"} {
		write(filepath.Join(tpl, f), "template "+f)
	}
	cloneJail := func(sbx string) []string {
		j := jailDirFor(sbx)
		write(filepath.Join(j, "rootfs.ext4"), "disk of "+sbx)
		write(filepath.Join(j, "snap", "config.json"), "{}")
		for _, f := range []string{"state.json", "memory-ranges"} {
			if err := os.Symlink(filepath.Join(tpl, f), filepath.Join(j, "snap", f)); err != nil {
				t.Fatal(err)
			}
		}
		return []string{"--api-socket", filepath.Join(j, "api.sock"), "--restore", "source_url=file://" + filepath.Join(j, "snap") + ",memory_restore_mode=ondemand"}
	}
	// PT_PERVM_TEST_GROUPS=988,993 runs each uid with a VM's real supplementary
	// groups (kvm, platinum), so TMPDIR can be on the data filesystem itself,
	// under the 0750 platinum:platinum /var/platinum.
	groups := "--clear-groups"
	if g := os.Getenv("PT_PERVM_TEST_GROUPS"); g != "" {
		groups = "--groups=" + g
	}
	as := func(uid int, args ...string) (string, error) {
		u := strconv.Itoa(uid)
		out, err := exec.Command(setpriv, append([]string{"--reuid=" + u, "--regid=" + u, groups, "--"}, args...)...).CombinedOutput()
		return strings.TrimSpace(string(out)), err
	}
	mustRead := func(uid int, p string) {
		t.Helper()
		if out, err := as(uid, "cat", p); err != nil {
			t.Fatalf("uid %d must read %s: %v: %s", uid, p, err, out)
		}
	}
	mustDeny := func(uid int, p string) {
		t.Helper()
		out, err := as(uid, "cat", p)
		if err == nil || !strings.Contains(out, "Permission denied") {
			t.Fatalf("uid %d must get EACCES on %s, got err=%v out=%q", uid, p, err, out)
		}
		t.Logf("uid %d: cat %s: %s", uid, p, out)
	}

	a, err := chPerVMPrepareLaunch("sbx_a", coldJail("sbx_a"))
	if err != nil {
		t.Fatal(err)
	}
	b, err := chPerVMPrepareLaunch("sbx_b", coldJail("sbx_b"))
	if err != nil {
		t.Fatal(err)
	}
	c, err := chPerVMPrepareLaunch("sbx_c", cloneJail("sbx_c"))
	skipNoACL(t, err)
	if err != nil {
		t.Fatal(err)
	}
	d, err := chPerVMPrepareLaunch("sbx_d", cloneJail("sbx_d"))
	if err != nil {
		t.Fatal(err)
	}
	for _, x := range []struct {
		sbx string
		id  *chVMIdentity
	}{{"sbx_a", a}, {"sbx_b", b}} {
		var st syscall.Stat_t
		if err := syscall.Stat(jailDirFor(x.sbx), &st); err != nil || int(st.Uid) != x.id.UID || st.Mode&0o777 != 0o700 {
			t.Fatalf("%s: uid %d mode %o, want %d 0700", x.sbx, st.Uid, st.Mode&0o777, x.id.UID)
		}
	}
	// Each VM's own jail: yes. Another VM's jail: EACCES.
	mustRead(a.UID, filepath.Join(jailDirFor("sbx_a"), "rootfs.ext4"))
	mustRead(b.UID, filepath.Join(jailDirFor("sbx_b"), "rootfs.ext4"))
	mustDeny(a.UID, filepath.Join(jailDirFor("sbx_b"), "rootfs.ext4"))
	mustDeny(b.UID, filepath.Join(jailDirFor("sbx_a"), "rootfs.ext4"))
	if out, err := as(a.UID, "ls", jailDirFor("sbx_b")); err == nil {
		t.Fatalf("uid %d listed another VM's jail: %s", a.UID, out)
	}
	// The shared template: both clones read it through their jails, a cold-boot
	// VM cannot read it at all, and nobody but root owns it.
	mustRead(c.UID, filepath.Join(jailDirFor("sbx_c"), "snap", "memory-ranges"))
	mustRead(d.UID, filepath.Join(jailDirFor("sbx_d"), "snap", "memory-ranges"))
	mustRead(d.UID, filepath.Join(jailDirFor("sbx_d"), "snap", "state.json"))
	mustDeny(a.UID, filepath.Join(tpl, "memory-ranges"))
	mustDeny(c.UID, filepath.Join(jailDirFor("sbx_d"), "rootfs.ext4"))
	var st syscall.Stat_t
	_ = syscall.Stat(filepath.Join(tpl, "memory-ranges"), &st)
	if st.Uid != 0 {
		t.Fatalf("template memory owned by %d, want root", st.Uid)
	}
	// C exits and is released; D keeps reading.
	chUIDs.bindPID(c.UID, 999999)
	chUIDs.bindPID(d.UID, 1234)
	live[d.UID] = []chUIDProc{{PID: 1234, CH: true, Sandbox: "sbx_d"}}
	now = now.Add(time.Hour)
	chUIDs.reconcile()
	mustDeny(c.UID, filepath.Join(tpl, "memory-ranges"))
	mustDeny(c.UID, filepath.Join(jailDirFor("sbx_c"), "rootfs.ext4"))
	mustRead(d.UID, filepath.Join(jailDirFor("sbx_d"), "snap", "memory-ranges"))
}
