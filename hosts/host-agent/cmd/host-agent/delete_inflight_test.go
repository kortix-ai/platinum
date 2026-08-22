package main

// sandbox.delete must not destroy a sandbox's disk while this host is still
// working on it.
//
// PROD 2026-08-11, ams-1:
//
//   12:21:16  restore_clone starts
//   12:24:41  CP hits the visibility timeout, stamps deleted_at, enqueues
//             sandbox.delete -> the host removes vms/<id>/
//   12:29:17  the STILL-RUNNING clone reads vms/<id>/snap/config.json -> gone
//
//     host-command sandbox.restore_clone failed: open
//     /var/platinum/data/vms/sbx_01KZRCA5ZTCPR07Y4NPWWNFRT6/snap/config.json:
//     no such file or directory
//
// The delete handler justified itself in comment with "the CP only enqueues
// sandbox.delete for a row it has already stamped deleted_at". True, and
// irrelevant: the CP stamps deleted_at ON TIMEOUT, which is exactly when work
// is still in flight. Same shape as the duplicate-IP and snapshot-sweep bugs —
// two components disagreeing about what "in use" means, with the destructive
// side acting alone.
//
// A host roll makes it MORE likely, because an agent restart delays command
// completion past the visibility timeout.

import (
	"os"
	"strings"
	"sync"
	"testing"
)

func resetBusy(t *testing.T) {
	t.Helper()
	sbxBusyMu.Lock()
	for k := range sbxBusy {
		delete(sbxBusy, k)
	}
	sbxBusyMu.Unlock()
	t.Cleanup(func() {
		sbxBusyMu.Lock()
		for k := range sbxBusy {
			delete(sbxBusy, k)
		}
		sbxBusyMu.Unlock()
	})
}

func TestBusyElsewhereIgnoresTheCallersOwnHold(t *testing.T) {
	// THE REASON sandboxBusy() COULD NOT BE USED. handle() marks the sandbox
	// busy at the dispatch choke point, so the delete handler always owns one
	// hold — sandboxBusy() can never read false from inside a handler, and a
	// delete guarded on it would refuse itself for ever.
	resetBusy(t)
	markSandboxBusy("sbx_a") // the delete's own hold, taken by handle()
	if !sandboxBusy("sbx_a") {
		t.Fatal("precondition: the caller's own hold should make sandboxBusy true")
	}
	if sandboxBusyElsewhere("sbx_a") {
		t.Fatal("the caller's OWN hold counts as somebody else — delete would never run")
	}
}

func TestBusyElsewhereSeesAConcurrentCommand(t *testing.T) {
	// THE INCIDENT: restore_clone holds one, delete arrives and holds another.
	resetBusy(t)
	markSandboxBusy("sbx_a") // restore_clone, still running
	markSandboxBusy("sbx_a") // sandbox.delete, just dispatched
	if !sandboxBusyElsewhere("sbx_a") {
		t.Fatal("a concurrent command is invisible — delete would remove vms/<id> underneath it")
	}
}

func TestBusyElsewhereClearsWhenTheOtherCommandFinishes(t *testing.T) {
	// The guard must DELAY a delete, never block it permanently: once the clone
	// finishes, the retried delete has to go through.
	resetBusy(t)
	markSandboxBusy("sbx_a")
	markSandboxBusy("sbx_a")
	clearSandboxBusy("sbx_a") // the clone finished
	if sandboxBusyElsewhere("sbx_a") {
		t.Fatal("still reads busy after the other command finished — the delete would never succeed")
	}
}

func TestBusyElsewhereIsPerSandbox(t *testing.T) {
	// A busy sandbox must not defer deletes for every other sandbox on the host.
	resetBusy(t)
	markSandboxBusy("sbx_busy")
	markSandboxBusy("sbx_busy")
	if sandboxBusyElsewhere("sbx_other") {
		t.Fatal("one busy sandbox blocks deletes for unrelated sandboxes")
	}
}

func TestBusyElsewhereOnEmptyIdAndUnknownId(t *testing.T) {
	resetBusy(t)
	if sandboxBusyElsewhere("") {
		t.Fatal("empty id must not read busy")
	}
	if sandboxBusyElsewhere("sbx_never_seen") {
		t.Fatal("unknown id must not read busy — it would defer every delete for ever")
	}
}

func TestBusyElsewhereIsRaceFree(t *testing.T) {
	// sbxBusy is shared mutable state read from the command dispatcher and the
	// reaper loop. Run with -race in CI.
	resetBusy(t)
	var wg sync.WaitGroup
	for i := 0; i < 50; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			markSandboxBusy("sbx_race")
			_ = sandboxBusyElsewhere("sbx_race")
			clearSandboxBusy("sbx_race")
		}()
	}
	wg.Wait()
	if sandboxBusyElsewhere("sbx_race") || sandboxBusy("sbx_race") {
		t.Fatal("holds leaked after every goroutine released")
	}
}

func TestSourceGuardDeleteChecksBusyBeforeRemoving(t *testing.T) {
	// The behavioural tests above exercise the predicate, so they would all pass
	// even if the delete handler never called it. Assert the wiring, with
	// comments stripped — the fix's own comment names what it replaced.
	raw, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	var code strings.Builder
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		code.WriteString(line)
		code.WriteByte('\n')
	}
	src := code.String()
	// Scope the ordering assertion to sandbox.delete.  Other command handlers
	// legitimately tear down their own failed VM earlier in handle().
	deleteStart := strings.Index(src, `case "sandbox.delete":`)
	if deleteStart < 0 {
		t.Fatal("could not locate sandbox.delete handler")
	}
	deleteSrc := src[deleteStart:]
	guard := strings.Index(deleteSrc, "sandboxBusyElsewhere(p.SandboxID)")
	stop := strings.Index(deleteSrc, "stopVM(p.SandboxID)")
	remove := strings.Index(deleteSrc, "removeSandboxLocalArtifacts(p.SandboxID)")
	if guard < 0 {
		t.Fatal("sandbox.delete no longer checks whether another command is in flight — " +
			"it can remove vms/<id> underneath a live restore_clone again")
	}
	if remove < 0 {
		t.Fatal("could not locate the artifact removal")
	}
	if stop < 0 {
		t.Fatal("could not locate the VM teardown")
	}
	if guard > stop {
		t.Fatal("the busy check happens AFTER VM teardown — delete can still destroy a live sandbox")
	}
	if guard > remove {
		t.Fatal("the busy check happens AFTER the removal — the disk is already gone")
	}
}
