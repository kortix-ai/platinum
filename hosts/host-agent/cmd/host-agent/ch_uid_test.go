package main

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

// The setpriv argv a PT_CH_UID launch must carry, spelled out literally so a
// change to what the dedicated user is granted has to change this test too.
// 421/421 is the pinned uid/gid below (chUIDLookup stubbed).
var wantUIDDrop = []string{"/usr/bin/setpriv", "--reuid=421", "--regid=421", "--init-groups", "--no-new-privs", "--inh-caps=-all", "--ambient-caps=-all", "--bounding-set=-all", "--"}

// pinCHUID makes PT_CH_UID name a user that resolves to uid/gid 421 without any
// real account, and drops the platinum group so the argv is the same on every
// machine (as noPlatinumGroup does for the capability-drop tests).
func pinCHUID(t *testing.T) {
	t.Helper()
	t.Setenv(chUIDEnv, "platinum-vmm")
	prev := chUIDLookup
	chUIDLookup = func(string) (int, int, bool) { return 421, 421, true }
	t.Cleanup(func() { chUIDLookup = prev })
	noPlatinumGroup(t)
}

// PT_CH_UID unset is byte-for-byte today: privdrop-only argv, or no wrapper at
// all when privdrop is also off.
func TestCHUIDUnsetIsUnchanged(t *testing.T) {
	prev := chUIDLookup
	chUIDLookup = func(string) (int, int, bool) {
		t.Fatal("must not be consulted when PT_CH_UID is unset")
		return 0, 0, false
	}
	t.Cleanup(func() { chUIDLookup = prev })
	noPlatinumGroup(t)

	t.Setenv(chUIDEnv, "")
	t.Setenv(chPrivDropEnv, "")
	if got := chPrivDropPrefix(nil); got != nil {
		t.Fatalf("drop off and no uid: prefix must be nil, got %q", got)
	}
	t.Setenv(chPrivDropEnv, "1")
	if got := chPrivDropPrefix(nil); !reflect.DeepEqual(got, wantPrivDrop) {
		t.Fatalf("privdrop only:\n got %q\nwant %q", got, wantPrivDrop)
	}
}

// PT_CH_UID set wraps CH in setpriv --reuid/--regid/--init-groups and drops
// nothing else — no --groups, because --init-groups brings the user's own kvm +
// platinum memberships. It turns the wrapper on even with PT_CH_PRIVDROP unset.
func TestCHUIDSetReuidsCH(t *testing.T) {
	pinCHUID(t)
	for _, pd := range []string{"", "1"} {
		t.Setenv(chPrivDropEnv, pd)
		if got := chPrivDropPrefix(nil); !reflect.DeepEqual(got, wantUIDDrop) {
			t.Fatalf("PT_CH_PRIVDROP=%q with PT_CH_UID:\n got %q\nwant %q", pd, got, wantUIDDrop)
		}
	}
	// Scope confirmation still finds CH behind the reuid flags.
	full := cat([]string{"systemd-run", "--scope", "--"}, wantUIDDrop, []string{"/x/cloud-hypervisor", "--api-socket", "a"})
	if got := scopeTarget(full); got != "/x/cloud-hypervisor" {
		t.Fatalf("scopeTarget behind --reuid = %q, want /x/cloud-hypervisor", got)
	}
}

// A VFIO launch cannot run as a non-root uid (CAP_IPC_LOCK), so it stays on the
// uid-0 path: ipc_lock kept, no --reuid, the platinum group when the host has one.
// It has no CAP_DAC_OVERRIDE there, so its jail must be root's: given to the CH
// user, the VMM died creating its API socket (found on the nested VFIO rig).
func TestCHUIDVFIOStaysRoot(t *testing.T) {
	pinCHUID(t) // pins uid AND clears the platinum group
	t.Setenv(chPrivDropEnv, "1")
	vfio := []string{"--api-socket", "/tmp/x.sock", "--device", "path=/sys/bus/pci/devices/0000:01:00.0,iommu=on"}
	if got := chPrivDropPrefix(vfio); !reflect.DeepEqual(got, wantPrivDropVFIO) {
		t.Fatalf("VFIO under PT_CH_UID:\n got %q\nwant %q (uid-0 path, ipc_lock, no --reuid)", got, wantPrivDropVFIO)
	}
	prev := chLchown
	t.Cleanup(func() { chLchown = prev })
	jailOwner := func(args []string) (owner [2]int) {
		chLchown = func(_ string, uid, gid int) error { owner = [2]int{uid, gid}; return nil }
		chownJailForCH(t.TempDir(), args)
		return owner
	}
	if vmm := jailOwner(nil); vmm == [2]int{0, 0} {
		t.Fatal("an ordinary launch's jail must be the CH user's")
	}
	if got := jailOwner(vfio); got != [2]int{0, 0} {
		t.Fatalf("a VFIO launch's jail went to %v, want root", got)
	}
}

// An unresolvable PT_CH_UID must not silently launch as root: readiness guards it
// and the prefix falls back to the uid-0 capability drop rather than reuid.
func TestCHUIDUnresolvedDoesNotReuid(t *testing.T) {
	t.Setenv(chUIDEnv, "nope")
	prev := chUIDLookup
	chUIDLookup = func(string) (int, int, bool) { return 0, 0, false }
	t.Cleanup(func() { chUIDLookup = prev })
	noPlatinumGroup(t)
	t.Setenv(chPrivDropEnv, "1")
	if got := chPrivDropPrefix(nil); !reflect.DeepEqual(got, wantPrivDrop) {
		t.Fatalf("unresolved uid must fall back to the capability drop, got %q", got)
	}
	if _, _, ok := chUIDForDrop(); ok {
		t.Fatal("chUIDForDrop must report not-ok for an unresolvable user")
	}
}

// The chown helpers are a no-op when PT_CH_UID is unset, and lchown to the pinned
// uid/gid when it is set. Lchown so a symlink is retargeted, not its destination.
func TestChownForCHRespectsFlag(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "real")
	if err := os.WriteFile(target, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}

	t.Setenv(chUIDEnv, "")
	chownForCH(target) // must not panic or change anything
	chownTreeForCH(dir)
	chownJailForCH(dir, nil)

	// With the flag on, chownForCH attempts an lchown to 421:421. On CI (non-root)
	// the lchown is refused by the kernel, which is fine — the call is wrapped and
	// never fails a caller; we only assert it consults the pinned lookup.
	pinCHUID(t)
	consulted := false
	prev := chUIDLookup
	chUIDLookup = func(string) (int, int, bool) { consulted = true; return 421, 421, true }
	t.Cleanup(func() { chUIDLookup = prev })
	chownForCH(target)
	if !consulted {
		t.Fatal("chownForCH must consult chUIDForDrop when PT_CH_UID is set")
	}
}

// pinRunningCH describes the CH serving apiSock: pid 4242 with the given
// identity, or no CH at all when pid is 0. It also records every lchown.
func pinRunningCH(t *testing.T, apiSock string, pid, uid, gid int) *[][3]any {
	t.Helper()
	prevPid, prevID, prevLchown := runningCHPid, chProcIdentity, chLchown
	runningCHPid = func(s string) int {
		if s != apiSock {
			t.Fatalf("looked up CH for %q, want %q", s, apiSock)
		}
		return pid
	}
	chProcIdentity = func(p int) (int, int, bool) {
		if p != pid {
			return 0, 0, false
		}
		return uid, gid, true
	}
	var calls [][3]any
	chLchown = func(path string, u, g int) error { calls = append(calls, [3]any{path, u, g}); return nil }
	t.Cleanup(func() { runningCHPid, chProcIdentity, chLchown = prevPid, prevID, prevLchown })
	return &calls
}

// Prod 2026-10-29: PT_CH_UID added with VMs up. A CH launched before that is
// uid 0 with CapEff 0, so the stop snapshot dir must stay root's (it owns it,
// rwx without CAP_DAC_OVERRIDE), not go to the newly configured platinum-vmm
// (where it is "other" r-x and the snapshot fails with EACCES).
func TestRunningUID0CHKeepsSnapDirRootWhenCHUIDSet(t *testing.T) {
	pinCHUID(t)
	calls := pinRunningCH(t, "/j/api.sock", 4242, 0, 0)
	chownForRunningCH("/j/api.sock", "/j/stop-snap")
	if want := [][3]any{{"/j/stop-snap", 0, 0}}; !reflect.DeepEqual(*calls, want) {
		t.Fatalf("lchown calls = %v, want %v", *calls, want)
	}
}

// The reverse: a CH launched as platinum-vmm, then PT_CH_UID removed. The dir
// must go to platinum-vmm, not stay root 0755 (no-op chown) where it cannot write.
func TestRunningCHUserOwnsSnapDirWhenCHUIDUnset(t *testing.T) {
	t.Setenv(chUIDEnv, "")
	calls := pinRunningCH(t, "/j/api.sock", 4242, 421, 421)
	chownForRunningCH("/j/api.sock", "/j/stop-snap")
	if want := [][3]any{{"/j/stop-snap", 421, 421}}; !reflect.DeepEqual(*calls, want) {
		t.Fatalf("lchown calls = %v, want %v", *calls, want)
	}
}

// No CH serving the socket (about to launch): the configured user, as before;
// nothing at all when PT_CH_UID is unset.
func TestNoRunningCHFallsBackToConfiguredUser(t *testing.T) {
	calls := pinRunningCH(t, "/j/api.sock", 0, 0, 0)
	t.Setenv(chUIDEnv, "")
	chownForRunningCH("/j/api.sock", "/j/x")
	if len(*calls) != 0 {
		t.Fatalf("PT_CH_UID unset, no CH: want no lchown, got %v", *calls)
	}
	pinCHUID(t)
	chownForRunningCH("/j/api.sock", "/j/x")
	if want := [][3]any{{"/j/x", 421, 421}}; !reflect.DeepEqual(*calls, want) {
		t.Fatalf("lchown calls = %v, want %v", *calls, want)
	}
}

// The identity is the fsuid/fsgid (4th column), the ids DAC checks.
func TestParseProcStatusFSIDs(t *testing.T) {
	st := "Name:\tcloud-hypervisor\nUmask:\t0022\nUid:\t1\t2\t3\t988\nGid:\t5\t6\t7\t989\nGroups:\t988 \n"
	if u, g, ok := parseProcStatusFSIDs(st); !ok || u != 988 || g != 989 {
		t.Fatalf("got %d %d %v, want 988 989 true", u, g, ok)
	}
	if _, _, ok := parseProcStatusFSIDs("Name:\tx\nUid:\t0\t0\t0\t0\n"); ok {
		t.Fatal("a status with no Gid line must not parse")
	}
	// The real reader agrees with this process's own ids.
	u, g, ok := chProcIdentity(os.Getpid())
	if !ok || u != os.Geteuid() || g != os.Getegid() {
		t.Fatalf("own /proc status: %d %d %v, want %d %d", u, g, ok, os.Geteuid(), os.Getegid())
	}
}
