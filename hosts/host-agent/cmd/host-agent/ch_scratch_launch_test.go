package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// scratchLaunch makes sbx's scratch file in a fresh data root, root-style
// (dir 0700, file 0600), and pins PT_CH_UID / PT_CH_UID_PER_VM. It returns the
// file, the CH args that attach it and the recorded lchowns.
func scratchLaunch(t *testing.T, sbx, chUID, perVM string) (string, []string, *[][3]any) {
	t.Helper()
	withScratchRoot(t)
	t.Setenv(chUIDEnv, chUID)
	t.Setenv(chUIDPerVMEnv, perVM)
	prevLookup, prevLchown := chUIDLookup, chLchown
	chUIDLookup = func(string) (int, int, bool) { return 997, 987, true }
	var calls [][3]any
	chLchown = func(p string, u, g int) error { calls = append(calls, [3]any{p, u, g}); return nil }
	t.Cleanup(func() { chUIDLookup, chLchown = prevLookup, prevLchown })
	if err := os.MkdirAll(scratchDir(), 0o700); err != nil {
		t.Fatal(err)
	}
	sp := scratchPath(sbx)
	if err := os.WriteFile(sp, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	return sp, []string{"--disk", "path=/x/rootfs.ext4", scratchDiskSpec(sbx, 1)}, &calls
}

func dirPerm(t *testing.T, p string) os.FileMode {
	t.Helper()
	fi, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	return fi.Mode().Perm()
}

// Prod node-5, 2026-10-30: a scratch file made under a uid 0 CH, then the first
// boot after PT_CH_UID landed. The dir was root 0700, so platinum-vmm could not
// reach the file and every boot died with EACCES. The launch now gives the file
// to platinum-vmm and the dir group traverse for its gid only.
func TestScratchForLaunchGivesTheCHUserTheFileAndTraverse(t *testing.T) {
	const sbx = "sbx_SCRATCHPERM1"
	sp, args, calls := scratchLaunch(t, sbx, "platinum-vmm", "")
	if err := chScratchForLaunch(sbx, args); err != nil {
		t.Fatal(err)
	}
	want := [][3]any{{sp, 997, 987}, {scratchDir(), -1, 987}}
	if len(*calls) != len(want) {
		t.Fatalf("lchowns = %v, want %v", *calls, want)
	}
	for i := range want {
		if (*calls)[i] != want[i] {
			t.Fatalf("lchown %d = %v, want %v", i, (*calls)[i], want[i])
		}
	}
	if got := dirPerm(t, scratchDir()); got != 0o710 {
		t.Fatalf("scratch dir mode = %o, want 710 (group traverse, nothing for others)", got)
	}
}

// PT_CH_UID removed (or a VFIO launch, which keeps uid 0): a capability-free
// uid 0 CH cannot open a platinum-vmm 0600 file, so it goes back to root. The
// dir is root's already: left alone.
func TestScratchForLaunchHandsTheFileBackToRootForAUID0CH(t *testing.T) {
	const sbx = "sbx_SCRATCHPERM2"
	for _, tc := range []struct {
		name, chUID string
		extra       []string
	}{
		{"no dedicated user", "", nil},
		{"vfio launch", "platinum-vmm", []string{"--device", "path=/sys/bus/pci/devices/0000:01:00.0"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			sp, args, calls := scratchLaunch(t, sbx, tc.chUID, "")
			args = append(args, tc.extra...)
			if err := chScratchForLaunch(sbx, args); err != nil {
				t.Fatal(err)
			}
			if len(*calls) != 1 || (*calls)[0] != [3]any{sp, 0, 0} {
				t.Fatalf("lchowns = %v, want only the file to root", *calls)
			}
			if got := dirPerm(t, scratchDir()); got != 0o700 {
				t.Fatalf("scratch dir mode = %o, want 700 untouched", got)
			}
		})
	}
}

// A uid per VM is handed its scratch file by chPerVMPrepareLaunch, and a launch
// that does not attach the file (another sandbox's, none at all) touches nothing.
func TestScratchForLaunchLeavesPerVMAndUnattachedLaunchesAlone(t *testing.T) {
	const sbx = "sbx_SCRATCHPERM3"
	_, args, calls := scratchLaunch(t, sbx, "platinum-vmm", "1")
	if err := chScratchForLaunch(sbx, args); err != nil || len(*calls) != 0 {
		t.Fatalf("per-VM launch: err=%v lchowns=%v, want none", err, *calls)
	}
	t.Setenv(chUIDPerVMEnv, "")
	if err := chScratchForLaunch(sbx, []string{"--disk", "path=/x/rootfs.ext4"}); err != nil || len(*calls) != 0 {
		t.Fatalf("no scratch attached: err=%v lchowns=%v, want none", err, *calls)
	}
	if err := chScratchForLaunch("sbx_OTHER", args); err != nil || len(*calls) != 0 {
		t.Fatalf("another sandbox's launch: err=%v lchowns=%v, want none", err, *calls)
	}
}

// The boot retry stops on CH refusing a host file: only what this launch
// appended to ch.log counts, so an earlier create's failure does not end a
// later boot's retries.
func TestCHLaunchDeniedReadsOnlyThisLaunchsOutput(t *testing.T) {
	jail := t.TempDir()
	log := filepath.Join(jail, chLogName)
	old := "cloud-hypervisor: old failure PermissionDenied path \"/old\"\n"
	if err := os.WriteFile(log, []byte(old), 0o600); err != nil {
		t.Fatal(err)
	}
	off := chLogSize(jail)
	if got := chLaunchDenied(jail, off); got != "" {
		t.Fatalf("nothing appended: got %q", got)
	}
	f, _ := os.OpenFile(log, os.O_APPEND|os.O_WRONLY, 0)
	f.WriteString("cloud-hypervisor: 0.019055s: <main> ERROR:cloud-hypervisor/src/main.rs:855 -- Fatal error: VmBoot(DeviceManager(Disk(BlockError { kind: Io, source: Os { code: 13, kind: PermissionDenied, message: \"Permission denied\" }, ctx: path \"/var/platinum/data/scratch/sbx_X.img\", op: Open })))\n")
	f.Close()
	got := chLaunchDenied(jail, off)
	if !strings.Contains(got, "/var/platinum/data/scratch/sbx_X.img") {
		t.Fatalf("denied = %q, want the scratch path", got)
	}
	// The pinned CH's own shape (ErrorContext with an Option path).
	off = chLogSize(jail)
	f, _ = os.OpenFile(log, os.O_APPEND|os.O_WRONLY, 0)
	f.WriteString("Fatal error: VmBoot(VmBoot(DeviceManager(Disk(BlockError { kind: Io, source: Some(Os { code: 13, kind: PermissionDenied, message: \"Permission denied\" }), ctx: Some(ErrorContext { path: Some(\"/var/platinum/data/scratch/sbx_Y.img\"), op: Some(Open) }) }))))\n")
	f.Close()
	if got := chLaunchDenied(jail, off); !strings.Contains(got, "/var/platinum/data/scratch/sbx_Y.img") {
		t.Fatalf("denied = %q, want the scratch path", got)
	}
	off = chLogSize(jail)
	f, _ = os.OpenFile(log, os.O_APPEND|os.O_WRONLY, 0)
	f.WriteString("vsock activation miss, no error\n")
	f.Close()
	if got := chLaunchDenied(jail, off); got != "" {
		t.Fatalf("a transient failure after a denied one: got %q", got)
	}
}
