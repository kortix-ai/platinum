package main

import (
	"os"
	"os/exec"
	"strings"
	"testing"
)

// A CH death-watcher must only tear down the boot it was attached to.
//
// THE PROD CASE (node-1, 2026-07-30, sbx_01KYKQF4NX4PJ614APG6ZGDEYP — a Kortix
// production sandbox):
//
//	12:21:36  cmd sandbox.stop   → paused, ip released
//	12:21:39  cmd sandbox.start  → resume: ch-spawned, api-pingable, ch-resumed
//	12:21:39  CH for sbx_… died unexpectedly (recovered pid=682696)
//	          → publishing failed-start + releasing resources
//	12:21:40  sandbox sbx_… resumed from stop-snap in 826ms    ← the NEW VM was FINE
//
// The vms map is keyed by sandbox id, which a stop→start reuses for a brand-new
// VM. The watcher for the OLD boot woke during the gap, saw its own pid gone
// (the stop killed it, exactly as intended), and called releaseDeadVM — which
// found the sandbox "still tracked" and deleted the REPLACEMENT. That dropped a
// healthy VM out of ownedSandboxes, so 60s later the control plane's phantom
// reaper marked a running customer box failed-start:
//
//	phantom_reaped: sandbox row was 'running' but host did not report
//	                ownership for >60s — marked failed-start
//
// vmEntry.epoch already existed for precisely this — the boot-watchdog and the
// virtiofsd supervisor both refuse to act on an epoch mismatch. The CH
// death-watchers were simply never given it.

func withVMs(t *testing.T, seed map[string]*vmEntry, body func()) {
	t.Helper()
	vmsMu.Lock()
	saved := vms
	vms = map[string]*vmEntry{}
	for k, v := range seed {
		vms[k] = v
	}
	vmsMu.Unlock()
	defer func() { vmsMu.Lock(); vms = saved; vmsMu.Unlock() }()
	body()
}

func tracked(id string) (*vmEntry, bool) {
	vmsMu.Lock()
	defer vmsMu.Unlock()
	v, ok := vms[id]
	return v, ok
}

// THE REGRESSION: the old boot's watcher must not evict the new boot.
func TestReleaseDeadVM_StaleWatcherLeavesTheReplacementAlone(t *testing.T) {
	const id = "sbx_01KYKQF4NX4PJ614APG6ZGDEYP"
	// The map holds boot #2 (the successful resume). The watcher below belongs
	// to boot #1, whose CH the deliberate stop already killed.
	withVMs(t, map[string]*vmEntry{id: {epoch: 2, ip: "10.42.1.235"}}, func() {
		releaseDeadVM(id, "recovered pid=682696", false, 1)
		v, ok := tracked(id)
		if !ok {
			t.Fatal("the healthy replacement was evicted by a stale watcher — this is the prod bug")
		}
		if v.epoch != 2 {
			t.Fatalf("tracked epoch = %d, want the replacement (2)", v.epoch)
		}
	})
}

// The watcher for the CURRENT boot must still work — that is its whole job.
func TestReleaseDeadVM_CurrentBootIsStillReleased(t *testing.T) {
	const id = "sbx_current"
	withVMs(t, map[string]*vmEntry{id: {epoch: 7}}, func() {
		releaseDeadVM(id, "pid=123", false, 7)
		if _, ok := tracked(id); ok {
			t.Fatal("a genuinely dead VM must be released, or its TAP/IP/GPU leak")
		}
	})
}

// A deliberate stop already removed the entry; a late watcher is a no-op.
func TestReleaseDeadVM_UntrackedIsANoOp(t *testing.T) {
	withVMs(t, map[string]*vmEntry{}, func() {
		releaseDeadVM("sbx_gone", "pid=1", false, 1)
		if _, ok := tracked("sbx_gone"); ok {
			t.Fatal("nothing should have been created")
		}
	})
}

// A failed attempt while sandbox.create still owns its cold-boot retry must
// release local resources, but it is not a terminal failed-start. In particular,
// Better Stack must not receive the same terminal alert that the CP intentionally
// suppresses; a later attempt may boot successfully.
func TestReleaseDeadVM_RetryCheckPrecedesTerminalAlert(t *testing.T) {
	src := readSource(t, "main.go")
	fn := src[strings.Index(src, "func releaseDeadVM("):]
	retry := strings.Index(fn, "retrying := isBootRetrying(sandboxID)")
	alert := strings.Index(fn, "captureErr(fmt.Errorf(\"cloud-hypervisor died unexpectedly")
	if retry < 0 || alert < 0 {
		t.Fatalf("releaseDeadVM landmarks missing (retry=%d alert=%d)", retry, alert)
	}
	if retry > alert {
		t.Fatal("releaseDeadVM emits a terminal CH-death alert before checking boot retry state")
	}
}

// Recovered VMs come from entryFromDisk with epoch 0. If trackVM did not stamp
// one, every re-adopted VM on the host would share epoch 0 — and 0 == 0 makes
// the guard above match unconditionally, quietly restoring the bug for exactly
// the path (a host-agent roll) where it bit.
func TestTrackVM_StampsAnEpochOnRecoveredEntries(t *testing.T) {
	withVMs(t, map[string]*vmEntry{}, func() {
		a := &vmEntry{ip: "10.42.0.2"} // as entryFromDisk builds it: epoch 0
		b := &vmEntry{ip: "10.42.0.3"}
		trackVM("sbx_a", a)
		trackVM("sbx_b", b)
		if a.epoch == 0 || b.epoch == 0 {
			t.Fatalf("recovered entries left at epoch 0 (a=%d b=%d)", a.epoch, b.epoch)
		}
		if a.epoch == b.epoch {
			t.Fatalf("two boots share epoch %d — epochs must be unique", a.epoch)
		}
	})
}

// An explicitly-set epoch must survive trackVM, or a live boot would be
// renumbered out from under the watcher already attached to it.
func TestTrackVM_KeepsAnExplicitEpoch(t *testing.T) {
	withVMs(t, map[string]*vmEntry{}, func() {
		v := &vmEntry{epoch: 99}
		trackVM("sbx_x", v)
		if v.epoch != 99 {
			t.Fatalf("epoch was overwritten to %d", v.epoch)
		}
	})
}

// Structural: every site that inserts into vms[] must set an epoch. Three of
// five did not before this change (both snapshot.go restore paths and the
// recovery commit), so the guard would have been comparing 0 against 0 on those
// paths. Nothing FAILS when a new insertion site forgets — it just silently
// re-opens the race — so the omission has to fail here.
func TestEveryVMInsertionSetsAnEpoch(t *testing.T) {
	for _, f := range []string{"main.go", "snapshot.go", "pause.go"} {
		src := readSource(t, f)
		for _, idx := range indexesOf(src, "vms[sandboxID] = ") {
			// Window BOTH ways: an inline `epoch:` sits inside the literal that
			// follows, while trackVM stamps one in the lines just above. Looking
			// only forward reports trackVM as unguarded — which it is not.
			lo, hi := max(0, idx-400), min(idx+400, len(src))
			if !strings.Contains(src[lo:hi], "epoch") {
				t.Fatalf("%s: a vms[] insertion near offset %d sets no epoch — "+
					"a death-watcher cannot tell that boot from a later one", f, idx)
			}
		}
	}
}

// ── tiny helpers, kept local ────────────────────────────────────────────────

func readSource(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(name)
	if err != nil {
		t.Fatalf("read %s: %v", name, err)
	}
	return string(b)
}

func indexesOf(s, sub string) []int {
	var out []int
	for i := 0; ; {
		j := strings.Index(s[i:], sub)
		if j < 0 {
			return out
		}
		out = append(out, i+j)
		i += j + len(sub)
	}
}

var _ = exec.Command // keep the import honest if the file is trimmed later
