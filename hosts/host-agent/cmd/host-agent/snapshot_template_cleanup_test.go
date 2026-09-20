package main

import (
	"os"
	"strings"
	"testing"
)

// snapshotTemplate must release the VM on EVERY failure, because its caller
// reports the sandbox as deleted on every failure.
//
// The two halves of that sentence disagreed until 2026-09-07. template.snapshot
// in main.go sets `stateUpdate = {"state": "deleted"}` outside its error branch,
// so the control plane forgets the sandbox whatever happens — while
// snapshotTemplate's failure paths returned without ever reaching stopVM.
//
// Prod 2026-09-07 10:45:41: a warm-capture reflink was refused at its deadline,
// the copy returned an error, and sbx_01M1XGFQ2E5VHYBN0BKNR9TVAX was left PAUSED
// holding its IP, TAP, jail and rootfs under a row that said deleted. Nothing
// collects that. sweepOrphanCH kills CH processes whose sandbox is NOT in vms[],
// and this one still is — stopVM is what removes it, and stopVM is what never
// ran. It sits there until the host-agent restarts.
//
// This is pinned at the source because the paths that produce it are the three
// exec'd ch-remote calls and a disk gate, none of which a unit test can stand
// up honestly. The claim is structural and the mutant is a deleted defer.
func TestSnapshotTemplateReleasesTheVMOnEveryFailure(t *testing.T) {
	b, err := os.ReadFile("snapshot.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(b)
	i := strings.Index(src, "func snapshotTemplate(")
	if i < 0 {
		t.Fatal("snapshotTemplate is gone or renamed — re-point this claim before deleting it")
	}
	body := src[i:]
	if j := strings.Index(body[1:], "\nfunc "); j > 0 {
		body = body[:j+1]
	}

	// A named error return is what lets a defer see the failure at all.
	if !strings.Contains(body, "(_ any, err error)") {
		t.Fatal("snapshotTemplate no longer names its error return, so a deferred cleanup cannot " +
			"observe a failure — every error path is back to leaking a paused VM under a row that " +
			"says deleted")
	}
	if !strings.Contains(body, "defer func() {") || !strings.Contains(body, "stopVM(sandboxID)") {
		t.Fatal("snapshotTemplate has no deferred stopVM — this is the 2026-09-07 ghost: the control " +
			"plane records the sandbox deleted while the guest keeps its IP, TAP and jail on the host")
	}
	deferAt := strings.Index(body, "defer func() {")
	// The cleanup has to be armed BEFORE the first thing that can fail with a
	// VM in hand. Armed after the pause, a failed pause still leaks — and that
	// one leaks a RUNNING guest, not a paused one.
	for _, first := range []string{`"pause"`, `os.RemoveAll(snapDir)`} {
		if at := strings.Index(body, first); at >= 0 && at < deferAt {
			t.Fatalf("the cleanup defer is armed AFTER %s, so a failure there still leaves a VM the "+
				"control plane has already been told is deleted", first)
		}
	}
	// The resume on the CH-snapshot failure path contradicted the caller: it put
	// a guest back on its feet under a row that said deleted, which is how one
	// address ends up with two VMs on it (reaper.go).
	if strings.Contains(body, `"resume"`) {
		t.Fatal("snapshotTemplate resumes the guest on a failure path again — the caller reports the " +
			"sandbox deleted regardless, so a resumed guest is a VM serving traffic that the control " +
			"plane believes is gone")
	}
}

// The other half of the contract, pinned where it lives: the caller really does
// report `deleted` unconditionally. If that ever becomes conditional, the defer
// above turns from a fix into data loss and this test says so out loud.
func TestTemplateSnapshotStillReportsDeletedUnconditionally(t *testing.T) {
	b, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(b)
	i := strings.Index(src, `case "template.snapshot":`)
	if i < 0 {
		t.Fatal(`the template.snapshot command handler is gone`)
	}
	body := src[i:]
	if j := strings.Index(body, "\n\tcase \""); j > 0 {
		body = body[:j]
	}
	if !strings.Contains(body, `stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "deleted"}`) {
		t.Fatal("template.snapshot no longer reports the sandbox deleted. If it now reports the " +
			"failure honestly instead, snapshotTemplate's deferred stopVM is destroying a sandbox " +
			"the control plane still believes in — change them together or not at all")
	}
	errBranch := strings.Index(body, "if err != nil {")
	delAt := strings.Index(body, `"state": "deleted"`)
	if errBranch >= 0 && delAt >= 0 && delAt < errBranch {
		t.Fatal("the deleted stateUpdate moved above the error check — re-read this pair")
	}
}
