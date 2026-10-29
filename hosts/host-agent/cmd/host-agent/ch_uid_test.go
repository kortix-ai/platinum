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
func TestCHUIDVFIOStaysRoot(t *testing.T) {
	pinCHUID(t) // pins uid AND clears the platinum group
	t.Setenv(chPrivDropEnv, "1")
	vfio := []string{"--api-socket", "/tmp/x.sock", "--device", "path=/sys/bus/pci/devices/0000:01:00.0,iommu=on"}
	if got := chPrivDropPrefix(vfio); !reflect.DeepEqual(got, wantPrivDropVFIO) {
		t.Fatalf("VFIO under PT_CH_UID:\n got %q\nwant %q (uid-0 path, ipc_lock, no --reuid)", got, wantPrivDropVFIO)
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
	chownJailForCH(dir)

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
