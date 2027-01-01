package main

// The heartbeat's stale list must not kill a VM this host is booting.
//
// Prod node-5, 2026-10-29: sandbox.start resumed sbx_01M63SFM… at 13:07:51; at
// 13:08:04, with the start still remounting volumes, the control plane listed it
// as stale and the agent reaped it. The remount died on a closed vsock and the
// start failed with volume_mount_failed.

import (
	"strings"
	"testing"
	"time"
)

func withStaleReapRecorder(t *testing.T) *[]string {
	t.Helper()
	var got []string
	prev := staleReap
	staleReap = func(id string, _ reportedVM) { got = append(got, id) }
	t.Cleanup(func() { staleReap = prev })
	return &got
}

// beat is what a heartbeat built now says of each sandbox.
func beat() map[string]reportedVM {
	_, reported := ownedSandboxSnapshot()
	return reported
}

func track(t *testing.T, id string, v *vmEntry) {
	t.Helper()
	vmsMu.Lock()
	vms[id] = v
	vmsMu.Unlock()
	t.Cleanup(func() { vmsMu.Lock(); delete(vms, id); vmsMu.Unlock() })
}

// A heartbeat's answer can come late. It is about the VM that beat reported,
// and must not kill the one a start has booted, or answered with, since.
func TestStaleListIsAboutTheVMTheBeatReported(t *testing.T) {
	const id = "sbx_stale_late"
	for name, since := range map[string]func(){
		"another VM was booted": func() { track(t, id, &vmEntry{}) },
		"a start was answered with the VM already up": func() {
			holdBootAgainstStaleReap(id, time.Now().Add(time.Minute))()
		},
		"it was stopped": func() { vmsMu.Lock(); delete(vms, id); vmsMu.Unlock() },
	} {
		t.Run(name, func(t *testing.T) {
			reaped := withStaleReapRecorder(t)
			track(t, id, &vmEntry{})
			late := beat()
			since()
			applyStaleList([]string{id}, late)
			if len(*reaped) != 0 {
				t.Fatalf("a late answer reaped %v", *reaped)
			}
			applyStaleList([]string{id}, beat())
			if len(*reaped) != 1 {
				t.Fatalf("reaped %v on the next beat; the deferral must not become a cancel", *reaped)
			}
		})
	}
}

func TestStaleListIsAboutTheHeldVMTheBeatReported(t *testing.T) {
	const id = "sbx_stale_held"
	reaped := withStaleReapRecorder(t)
	addPending(id, &pendingVM{})
	t.Cleanup(func() { dropPending(id) })
	late := beat()
	applyStaleList([]string{id}, late)
	if len(*reaped) != 1 {
		t.Fatalf("reaped %v; a VM held for re-adoption is reaped too", *reaped)
	}
	dropPending(id)
	track(t, id, &vmEntry{}) // re-adopted, or booted anew
	applyStaleList([]string{id}, late)
	if len(*reaped) != 1 {
		t.Fatal("a late answer about the held VM reaped the tracked one")
	}
}

// The last check is the one that takes the VM off the books.
func TestReapStaleVMTakesOnlyTheReportedVM(t *testing.T) {
	const id = "sbx_stale_exact"
	track(t, id, &vmEntry{})
	late := beat()[id]
	now := &vmEntry{}
	track(t, id, now)
	if reapStaleVM(id, late) == nil {
		t.Fatal("reaped on an answer about an earlier VM")
	}
	vmsMu.Lock()
	defer vmsMu.Unlock()
	if vms[id] != now {
		t.Fatal("the newer VM lost its entry")
	}
}

func TestStaleListSparesASandboxBeingBooted(t *testing.T) {
	reaped := withStaleReapRecorder(t)
	const booting, gone = "sbx_stale_booting", "sbx_stale_gone"
	release := holdBootAgainstStaleReap(booting, time.Now().Add(time.Minute)) // sandbox.start, mid volume remount
	applyStaleList([]string{booting, gone}, beat())
	if len(*reaped) != 1 || (*reaped)[0] != gone {
		t.Fatalf("reaped %v; want only %s — a VM under an in-flight start was killed", *reaped, gone)
	}

	// The start ends; the next beat still names it, and now it goes.
	release()
	*reaped = nil
	applyStaleList([]string{booting}, beat())
	if len(*reaped) != 1 || (*reaped)[0] != booting {
		t.Fatalf("reaped %v after the boot ended; the deferral must not become a cancel", *reaped)
	}
}

func TestBootHoldsStack(t *testing.T) {
	const id = "sbx_stale_refcount"
	later := time.Now().Add(time.Minute)
	r1 := holdBootAgainstStaleReap(id, later)
	r2 := holdBootAgainstStaleReap(id, later)
	r1()
	if !sandboxBooting(id) {
		t.Fatal("the first boot to finish released the second's hold")
	}
	r1() // a double release must not drop the other hold
	if !sandboxBooting(id) {
		t.Fatal("a repeated release dropped another boot's hold")
	}
	r2()
	if sandboxBooting(id) {
		t.Fatal("hold outlived both boots")
	}
	holdBootAgainstStaleReap("", later)
	if sandboxBooting("") {
		t.Fatal("empty id created a hold")
	}
	// One live hold is enough, whatever an older one sharing the id says.
	rOld := holdBootAgainstStaleReap(id, time.Now().Add(-time.Second))
	rNew := holdBootAgainstStaleReap(id, later)
	if !sandboxBooting(id) {
		t.Fatal("an expired hold masked a live one")
	}
	rOld()
	rNew()
}

func TestBootHoldEndsAtTheControlPlanesDeadline(t *testing.T) {
	vt := int64(180)
	recv := time.Now().Add(-time.Minute)
	c := hostCommand{Op: "sandbox.start", VisibilityTimeoutS: &vt, receivedAt: recv}
	if got, want := bootHoldUntil(c), recv.Add(180*time.Second); !got.Equal(want) {
		t.Fatalf("hold until %v; want the command's deadline %v", got, want)
	}
	// No deadline on the command: still bounded.
	got := bootHoldUntil(hostCommand{Op: "sandbox.start"})
	if d := time.Until(got); d <= 0 || d > bootHoldFallback {
		t.Fatalf("hold with no deadline runs %v; want a bound of at most %v", d, bootHoldFallback)
	}
}

func TestOnlyBootOpsHoldAgainstStaleReap(t *testing.T) {
	for _, op := range []string{"sandbox.create", "sandbox.start", "sandbox.restore", "sandbox.restore_from_backup",
		"sandbox.restore_clone", "sandbox.resize_boot", "sandbox.clone"} {
		if !vmLifecycleOps[op] {
			t.Errorf("%s builds a VM but does not hold it against the stale reap", op)
		}
	}
	// A deleted or moved sandbox with a backup or exec in flight is still reaped.
	for _, op := range []string{"sandbox.backup", "sandbox.exec", "sandbox.delete", "sandbox.stop", "sandbox.snapshot"} {
		if vmLifecycleOps[op] {
			t.Errorf("%s does not build a VM and must not defer the stale reap", op)
		}
	}
}

func TestSourceGuardDispatchMarksBootAndHeartbeatConsultsIt(t *testing.T) {
	src := stripGoComments(readSource(t, "main.go"))
	i := strings.Index(src, "func handle(ctx context.Context, c hostCommand)")
	if i < 0 {
		t.Fatal("handle() not found")
	}
	body := src[i:reapMin(i+2500, len(src))]
	if !strings.Contains(body, "vmLifecycleOps[c.Op]") ||
		!strings.Contains(body, "defer holdBootAgainstStaleReap(sbxLabel, bootHoldUntil(c))()") {
		t.Fatal("handle() no longer holds a booting sandbox against the stale reap")
	}
	if !strings.Contains(src, "applyStaleList(resp.Stale, sendInMap)") {
		t.Fatal("the heartbeat reaps resp.Stale without the in-flight boot guard")
	}
	if strings.Contains(src, "volReapStaleVM(sid") {
		t.Fatal("a direct volReapStaleVM on the stale list bypasses the in-flight boot guard")
	}
}

// A boot that outlives the control plane's deadline for it no longer holds the
// reap. By then the control plane has failed the command and settled the row
// (failed-start, a start on another host, a delete), and this host's VM, TAP,
// capacity and open volume generation are exactly what the stale list exists to
// reclaim. Before the hold, killing CH was also what freed a wedged handler.
func TestExpiredBootHoldNoLongerBlocksTheReap(t *testing.T) {
	reaped := withStaleReapRecorder(t)
	const wedged = "sbx_stale_wedged"
	release := holdBootAgainstStaleReap(wedged, time.Now().Add(-time.Second))
	defer release()
	applyStaleList([]string{wedged}, beat())
	if len(*reaped) != 1 || (*reaped)[0] != wedged {
		t.Fatalf("reaped %v; a boot past its deadline still held its VM against the stale reap", *reaped)
	}
}
