package main

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func vmJail(t *testing.T, id string) string {
	t.Helper()
	jail := filepath.Join(dataRoot, "vms", id)
	if err := os.MkdirAll(jail, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(jail, "rootfs.ext4"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	return jail
}

func isThere(p string) bool { _, err := os.Lstat(p); return err == nil }

// leftTAPs has the TAPs that are torn down noted, not touched.
func leftTAPs(t *testing.T) *[]string {
	t.Helper()
	var taps []string
	old := teardownLeftTAP
	teardownLeftTAP = func(tap string) { taps = append(taps, tap) }
	t.Cleanup(func() { teardownLeftTAP = old })
	return &taps
}

func withLeftWait(t *testing.T, d time.Duration) {
	t.Helper()
	old := leftBuildVMsWait
	leftBuildVMsWait = d
	t.Cleanup(func() { leftBuildVMsWait = old })
}

// The build VMs of an earlier agent end, running or not, with their TAPs, and a sandbox
// beside them does not notice. Not even one that has the same TAP by now.
func TestLeftBuildVMsEndAndSandboxesStay(t *testing.T) {
	withDataRoot(t, t.TempDir())
	taps := leftTAPs(t)
	running, reused, stopped, sandbox := vmJail(t, buildVMPrefix+"running"), vmJail(t, buildVMPrefix+"reused"), vmJail(t, buildVMPrefix+"stopped"), vmJail(t, "sbx_beside")
	startJailCH(t, running, "--net", "tap=pt-tap-71,mac=02:00:00:00:00:01")
	startJailCH(t, reused, "--net", "tap=pt-tap-72,mac=02:00:00:00:00:02")
	sandboxPid := startJailCH(t, sandbox, "--net", "tap=pt-tap-72,mac=02:00:00:00:00:03")

	<-endLeftBuildVMs()

	if n := len(liveCHPidsForJail(running)) + len(liveCHPidsForJail(reused)); n != 0 {
		t.Errorf("%d build VMs still run", n)
	}
	for _, jail := range []string{running, reused, stopped} {
		if isThere(jail) {
			t.Errorf("%s is still there", filepath.Base(jail))
		}
	}
	if len(liveCHPidsForJail(sandbox)) != 1 && !decoyKilledByOthers(sandboxPid) {
		t.Errorf("the sandbox's hypervisor (pid %d) is gone", sandboxPid)
	}
	if !isThere(filepath.Join(sandbox, "rootfs.ext4")) {
		t.Error("the sandbox's disk is gone")
	}
	if slices.Contains(*taps, "pt-tap-72") {
		t.Error("the sandbox lost its TAP")
	}
	// Another hypervisor on this machine may not say its TAP; then none is touched.
	if len(*taps) == 0 {
		t.Log("no TAP was torn down: some hypervisor here does not say which it has")
	} else if !slices.Equal(*taps, []string{"pt-tap-71"}) {
		t.Errorf("torn down: %v", *taps)
	}
}

// A TAP goes only when every hypervisor that runs says that it has another.
func TestLeftBuildVMsTAPsThatNobodyHas(t *testing.T) {
	withDataRoot(t, t.TempDir())
	a, b := vmJail(t, "sbx_a"), vmJail(t, "sbx_b")
	says := startJailCH(t, a, "--net", "tap=pt-tap-72,mac=02:00:00:00:00:03")
	free := unclaimedTAPs(map[string]bool{"pt-tap-71": true, "pt-tap-72": true}, map[string]int{a: says})
	if !slices.Equal(free, []string{"pt-tap-71"}) && !decoyKilledByOthers(says) {
		t.Errorf("free: %v", free)
	}
	silent := startJailCH(t, b)
	if free := unclaimedTAPs(map[string]bool{"pt-tap-71": true}, map[string]int{a: says, b: silent}); len(free) != 0 && !decoyKilledByOthers(silent) {
		t.Errorf("one does not say which it has, and these are free: %v", free)
	}
}

// A hypervisor belongs to the jail its --api-socket is in, whatever else it names.
func TestLeftBuildVMIsFoundByItsSocket(t *testing.T) {
	withDataRoot(t, t.TempDir())
	taps := leftTAPs(t)
	jail := vmJail(t, buildVMPrefix+"1")
	for _, other := range []string{"sbx_reads", buildVMPrefix[:len(buildVMPrefix)-1] + "x"} { // no build VM's name
		pid := startJailCH(t, vmJail(t, other), "--disk", "path="+jail+"0/rootfs.ext4", "path="+jail+"/rootfs.ext4")
		defer func() {
			if len(liveCHPidsForJail(filepath.Join(dataRoot, "vms", other))) != 1 && !decoyKilledByOthers(pid) {
				t.Errorf("%s was killed", other)
			}
		}()
	}
	<-endLeftBuildVMs()
	if isThere(jail) || len(*taps) != 0 {
		t.Errorf("the jail is there: %v, TAPs torn down: %v", isThere(jail), *taps)
	}
}

// A hypervisor that outlives SIGKILL may still write its disks: its jail and its TAP
// stay. However many there are, the agent's start waits once.
func TestLeftBuildVMsThatDoNotEndKeepTheirJails(t *testing.T) {
	withLeftWait(t, time.Second)
	taps := leftTAPs(t)
	oldOps, oldAgain := buildVMOps, buildVMEndAgain
	t.Cleanup(func() { buildVMOps, buildVMEndAgain = oldOps, oldAgain })
	buildVMEndAgain = time.Millisecond
	var ended atomic.Bool
	buildVMOps.kill = func(string, buildVMProc) bool { return ended.Load() }
	onSurvivingDecoy(t, buildVMPrefix+"wedged", func(root, jail string, pid int) string {
		withDataRoot(t, root)
		*taps = nil
		for i := range 4 {
			startJailCH(t, vmJail(t, fmt.Sprintf("%swedged%d", buildVMPrefix, i)), "--net", "tap=pt-tap-73,mac=02:00:00:00:00:01")
		}
		gone := vmJail(t, buildVMPrefix+"stopped")
		start := time.Now()
		done := endLeftBuildVMs()
		took := time.Since(start)
		<-done
		held := len(buildVMPlaces)
		ended.Store(true)
		buildVMPlaces <- struct{}{} // free again when they are gone
		<-buildVMPlaces
		ended.Store(false)
		switch {
		case decoyKilledByOthers(pid):
			return ""
		case !isThere(jail):
			return "the jail of a hypervisor that still runs is gone"
		case held != 1:
			return "the next build would have a VM beside it"
		case len(*taps) != 0:
			return fmt.Sprintf("its TAP is gone: %v", *taps)
		case isThere(gone):
			return "one that has ended waits for those that do not"
		case took < time.Second || took > 3*time.Second:
			return fmt.Sprintf("5 of them took %s, with a second for all", took)
		}
		return ""
	})
}

// Only a directory is deleted, and nothing through a link or a mount, nor when mounts
// cannot be read.
func TestLeftJailIsDeletedAloneOrNotAtAll(t *testing.T) {
	withDataRoot(t, t.TempDir())
	elsewhere := vmJail(t, "sbx_linked")
	link := filepath.Join(dataRoot, "vms", buildVMPrefix+"link")
	if err := os.Symlink(elsewhere, link); err != nil {
		t.Fatal(err)
	}
	inside := vmJail(t, buildVMPrefix+"holdslink")
	if err := os.Symlink(elsewhere, filepath.Join(inside, "x")); err != nil {
		t.Fatal(err)
	}
	<-endLeftBuildVMs()
	if !isThere(link) || isThere(inside) || !isThere(filepath.Join(elsewhere, "rootfs.ext4")) {
		t.Errorf("link %v, jail with a link in it %v, what they point to %v", isThere(link), isThere(inside), isThere(filepath.Join(elsewhere, "rootfs.ext4")))
	}

	jail := vmJail(t, buildVMPrefix+"mounted")
	info := filepath.Join(t.TempDir(), "mountinfo")
	prev := jailTrashMountInfo
	jailTrashMountInfo = info
	t.Cleanup(func() { jailTrashMountInfo = prev })
	<-endLeftBuildVMs() // no such file
	if !isThere(jail) {
		t.Fatal("deleted with its mounts unknown")
	}
	line := "36 35 98:0 / " + filepath.Join(jail, "mnt") + " rw,noatime shared:1 - ext4 /dev/loop0 rw\n"
	if err := os.WriteFile(info, []byte(line), 0o600); err != nil {
		t.Fatal(err)
	}
	<-endLeftBuildVMs()
	if !isThere(jail) {
		t.Fatal("deleted through a mount")
	}
	if err := os.WriteFile(info, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	<-endLeftBuildVMs()
	if isThere(jail) {
		t.Fatal("no mount any more, and the jail stays")
	}
}

// They end before recovery reserves the addresses in use, and before the control
// plane may start their builds again.
func TestLeftBuildVMsEndFirst(t *testing.T) {
	src := srcOf(t, "main.go")
	call := strings.Index(src, "\n\tendLeftBuildVMs()\n")
	if call < 0 {
		t.Fatal("the agent's start does not end them")
	}
	for _, next := range []string{"\n\trecoverRunningVMs()\n", "\n\treconcileOrphanedCommands()\n", "\n\treleasePreviousAgentClaims()\n"} {
		if at := strings.Index(src, next); at < call {
			t.Errorf("%s comes before endLeftBuildVMs, or is gone", strings.TrimSpace(next))
		}
	}
}
