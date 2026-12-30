package main

// The disk reaper must not delete a jail dir the host is working in.
//
// The CP decides what is orphaned from ITS view, and a spawn in progress looks
// exactly like an orphan to it: the jail dir exists and its files are written,
// but no VM is live yet. Deleting it mid-flight produced, on prod 2026-08-10:
//
//   sandbox.restore_clone failed: open …/snap/config.json:
//   no such file or directory
//
// Same shape as the CAS temp-file race, the restoreClone jail cleanup and the
// stale-binary roll found the same day — two components with different ideas of
// what "in use" means, and the destructive one acting alone.

import (
	"os"
	"strings"
	"sync"
	"testing"
)

func TestBusySandboxIsHeldAgainstTheReaper(t *testing.T) {
	// THE PROD FAILURE: a command is in flight, the CP says reap.
	const id = "sbx_reapguard_inflight"
	clearAll(id)
	markSandboxBusy(id)
	defer clearSandboxBusy(id)
	if !sandboxBusy(id) {
		t.Fatal("an in-flight sandbox is not held — its jail dir would be deleted mid-spawn")
	}
}

func TestIdleSandboxIsReapable(t *testing.T) {
	// The guard must not become a leak: a genuinely orphaned dir has to go, or
	// a disk that has hit ENOSPC before fills up again.
	const id = "sbx_reapguard_idle"
	clearAll(id)
	if sandboxBusy(id) {
		t.Fatal("an idle sandbox is held — orphan dirs would never be reaped")
	}
}

func TestHoldIsRefcountedAcrossOverlappingCommands(t *testing.T) {
	// Two commands can target one sandbox. If the first to finish cleared the
	// hold outright, the second would be reaped out from under itself — the
	// exact bug, reintroduced by the fix.
	const id = "sbx_reapguard_two"
	clearAll(id)
	markSandboxBusy(id)
	markSandboxBusy(id)
	clearSandboxBusy(id)
	if !sandboxBusy(id) {
		t.Fatal("the second command's hold was released by the first's completion")
	}
	clearSandboxBusy(id)
	if sandboxBusy(id) {
		t.Fatal("hold outlived both commands — this sandbox could never be reaped")
	}
}

func TestHoldDoesNotLeakEntries(t *testing.T) {
	// The map must return to empty, or it grows for the agent's lifetime.
	const id = "sbx_reapguard_leak"
	clearAll(id)
	markSandboxBusy(id)
	clearSandboxBusy(id)
	sbxBusyMu.Lock()
	_, present := sbxBusy[id]
	sbxBusyMu.Unlock()
	if present {
		t.Fatal("entry left behind at zero refcount")
	}
}

func TestHoldIsConcurrencySafe(t *testing.T) {
	const id = "sbx_reapguard_race"
	clearAll(id)
	var wg sync.WaitGroup
	for i := 0; i < 200; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); markSandboxBusy(id); clearSandboxBusy(id) }()
	}
	wg.Wait()
	if sandboxBusy(id) {
		t.Fatal("refcount did not settle to zero under concurrency")
	}
}

func TestEmptyIdIsIgnored(t *testing.T) {
	// Commands without a sandbox (template builds) pass "" — that must not
	// create a phantom hold keyed on the empty string.
	markSandboxBusy("")
	clearSandboxBusy("")
	if sandboxBusy("") {
		t.Fatal(`empty id created a hold`)
	}
}

func TestSourceGuardReaperConsultsTheHold(t *testing.T) {
	// The behavioural tests above exercise the registry, not the reaper. A
	// reaper that never calls sandboxBusy would pass all of them while still
	// deleting live jail dirs.
	raw, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(raw)
	i := strings.Index(src, "resp.ReapDisk")
	if i < 0 {
		t.Fatal("reaper loop not found")
	}
	// Strip comments: the fix's own comment explains the delete it prevents, and
	// a guard that reads prose instead of code measures the wrong thing.
	loop := stripGoComments(src[i:reapMin(i+2500, len(src))])
	if !strings.Contains(loop, "sandboxBusy(sid)") {
		t.Fatal("the reaper removes jail dirs without checking for in-flight commands")
	}
	// Anchor on the jaildir call itself: the ReapTemplates RemoveAll further down
	// the same window must not satisfy this guard by accident.
	if !strings.Contains(loop, "trashJailDir(sid)") || strings.Contains(loop, "os.RemoveAll(dir)") {
		t.Fatal("the reaper no longer moves the jail dir out through trashJailDir")
	}
	if strings.Index(loop, "sandboxBusy(sid)") > strings.Index(loop, "trashJailDir(sid)") {
		t.Fatal("the check runs AFTER the jail dir is moved out — it must gate it")
	}
}

func TestSourceGuardDispatchMarksBusy(t *testing.T) {
	// Marked at the dispatch choke point, so every spawn path is covered.
	raw, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(raw)
	i := strings.Index(src, "func handle(ctx context.Context, c hostCommand)")
	if i < 0 {
		t.Fatal("handle() not found")
	}
	// The dispatch prefix also fences relay authority. Inspect the complete
	// handler, not a byte window which moved before the unchanged hold.
	body := src[i : strings.Index(src[i:], "\nfunc ")+i]
	if !strings.Contains(body, "markSandboxBusy(sbxLabel)") ||
		!strings.Contains(body, "defer clearSandboxBusy(sbxLabel)") {
		t.Fatal("handle() no longer holds the sandbox for the life of the command")
	}
}

func stripGoComments(s string) string {
	var b strings.Builder
	for _, line := range strings.Split(s, "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		b.WriteString(line)
		b.WriteByte('\n')
	}
	return b.String()
}

func reapMin(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func clearAll(id string) {
	sbxBusyMu.Lock()
	delete(sbxBusy, id)
	sbxBusyMu.Unlock()
}
