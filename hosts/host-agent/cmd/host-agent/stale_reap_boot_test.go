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
)

func withStaleReapRecorder(t *testing.T) *[]string {
	t.Helper()
	var got []string
	prev := staleReap
	staleReap = func(id string) { got = append(got, id) }
	t.Cleanup(func() { staleReap = prev })
	return &got
}

func TestStaleListSparesASandboxBeingBooted(t *testing.T) {
	reaped := withStaleReapRecorder(t)
	const booting, gone = "sbx_stale_booting", "sbx_stale_gone"
	markSandboxBooting(booting) // sandbox.start, mid volume remount
	applyStaleList([]string{booting, gone})
	if len(*reaped) != 1 || (*reaped)[0] != gone {
		t.Fatalf("reaped %v; want only %s — a VM under an in-flight start was killed", *reaped, gone)
	}

	// The start ends; the next beat still names it, and now it goes.
	clearSandboxBooting(booting)
	*reaped = nil
	applyStaleList([]string{booting})
	if len(*reaped) != 1 || (*reaped)[0] != booting {
		t.Fatalf("reaped %v after the boot ended; the deferral must not become a cancel", *reaped)
	}
}

func TestBootHoldIsRefcounted(t *testing.T) {
	const id = "sbx_stale_refcount"
	markSandboxBooting(id)
	markSandboxBooting(id)
	clearSandboxBooting(id)
	if !sandboxBooting(id) {
		t.Fatal("the first boot to finish released the second's hold")
	}
	clearSandboxBooting(id)
	if sandboxBooting(id) {
		t.Fatal("hold outlived both boots")
	}
	markSandboxBooting("")
	if sandboxBooting("") {
		t.Fatal("empty id created a hold")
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
	if !strings.Contains(body, "vmLifecycleOps[c.Op]") || !strings.Contains(body, "markSandboxBooting(sbxLabel)") ||
		!strings.Contains(body, "defer clearSandboxBooting(sbxLabel)") {
		t.Fatal("handle() no longer holds a booting sandbox against the stale reap")
	}
	if !strings.Contains(src, "applyStaleList(resp.Stale)") {
		t.Fatal("the heartbeat reaps resp.Stale without the in-flight boot guard")
	}
	if strings.Contains(src, "volReapStaleVM(sid)") {
		t.Fatal("a direct volReapStaleVM on the stale list bypasses the in-flight boot guard")
	}
}
