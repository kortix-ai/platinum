package main

// EVERY heartbeat body must carry the capability fields — not just the 5 s beat.
//
// The control plane's heartbeat handler writes two scalar columns straight from
// the body, unconditionally, with ABSENT ⇒ 0:
//
//	upd.casTrashV     = body.casTrashV ?? 0    // hosts.cas_trash_v
//	upd.secretPolicyV = body.secretsV  ?? 0    // hosts.secret_policy_v
//
// That is deliberate. A capability has to be able to FALL: an agent rolled back
// to a binary that cannot read chunks-trash/ must stop the sweep, and one that
// lost the org-secret datapath must stop attracting credential-bearing
// sandboxes. A latched value would describe a host that no longer exists.
//
// The design only works because of a promise the 5 s beat makes in its own
// comment: the fields are "sent unconditionally so that 'the field is missing'
// only ever means 'the agent predates it', never 'this beat happened to omit
// it'." Any OTHER caller of the same endpoint inherits that obligation.
//
// PROD 2026-08-15, measured. snapshotOrphanSweep reused the heartbeat endpoint
// as a cheap "is this sandbox really gone?" probe and sent only diskJailDirs.
// Every run retracted BOTH capabilities on that host until the next 5 s beat.
// The nightly cas-gc-s3 sweep — which re-reads the gate per batch — sampled the
// trough:
//
//	swept: orphans=547644 (534.81 GiB) deleted=175500 ... STOPPED EARLY:
//	1 of 3 hosts cannot read the quarantine namespace (need casTrashV>=1):
//	host_64C819...(v0, agent git:6e723dcbf7f4) — roll the host-agent before sweeping
//
// It stopped at 32%. ~363 GiB stayed on the floor for a day. All three hosts ran
// the SAME binary (sha 297dcf75de79), none had restarted in 17 hours, and all
// three read cas_trash_v=1 minutes later. The remediation it printed — roll the
// agent — would have changed nothing, because the binary was never the problem.
//
// THE CLASS: a field whose ABSENCE carries meaning, written by more than one
// sender. Only the sender that knows the contract honours it; the others encode
// "I didn't mention it" as "I don't have it". Cousin of the guard-that-cannot-
// run bugs (layer-cache gate on the wrong filesystem, restore's e2fsck behind
// `if diskGb > 0`) — in all three the mechanism reads healthy while measuring
// the wrong thing.
//
// A behavioural test cannot catch this: each sender is correct in isolation.
// The invariant is over the SET of senders, so the guard has to be too.
//
// Run this file on its own (CI: go test -run).

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The fields the CP replaces-from-body on every beat. Adding a third such column
// on the CP side means adding it here and to every sender.
// hosts.metadata.runnerKinds is the third: the CP does not write 0, it DELETES
// the key when the beat omits it (hosts.ts, `metadata - 'runnerKinds'`), and
// hostRunnerKindGate then reads the host as microVM-only. Same class, same
// blast radius — a cell-capable host stops being offered isolate work — and it
// shipped past the first version of this guard because the list below only
// named the two columns that had already burned us.
var beatCapabilityFields = []string{"casTrashV", "secretsV", "runnerKinds"}

// heartbeatPost is how a beat is sent; both spellings appear in the tree
// (fmt.Sprintf in the main loop, string concat elsewhere).
const heartbeatRoute = `/internal/hosts/`

func TestEveryHeartbeatSenderCarriesTheCapabilityFields(t *testing.T) {
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatal(err)
	}
	senders := 0
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		raw, err := os.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		src := stripGoComments(string(raw))
		// A file is a heartbeat sender if it posts to the heartbeat route.
		if !strings.Contains(src, heartbeatRoute) || !strings.Contains(src, `heartbeat"`) {
			continue
		}
		if !strings.Contains(src, "postJSON") {
			continue
		}
		senders++
		for _, f := range beatCapabilityFields {
			if !strings.Contains(src, f) {
				t.Errorf("%s posts to the heartbeat endpoint but never sets %q — the CP writes "+
					"that column with absent⇒0, so this sender RETRACTS the capability every time "+
					"it runs. This is the 2026-08-15 bug that stopped the chunk sweep at 32%% and "+
					"left ~363 GiB unreclaimed.", filepath.Base(name), f)
			}
		}
		if !strings.Contains(src, "addSharedVolumeCapability(body)") {
			t.Errorf("%s posts to the heartbeat endpoint but does not add the replace-on-beat Shared Volume capability", filepath.Base(name))
		}
		if !strings.Contains(src, "addJuiceFSVolumeCapability(body)") {
			t.Errorf("%s posts to the heartbeat endpoint but does not add the replace-on-beat JuiceFS capability — "+
				"the CP writes juicefs_volume_v with absent⇒0, so this sender retracts it every time it runs. "+
				"A healthy, mounted, correctly-fingerprinted host then reports juicefsVolumeV=0 and is silently "+
				"excluded from JuiceFS scheduling with no log line explaining why.", filepath.Base(name))
		}
	}
	// If the route ever gets renamed this test would silently pass over an empty
	// set and defend nothing — the exact failure mode it exists to prevent.
	if senders < 3 {
		t.Fatalf("found only %d heartbeat senders; expected at least 3 (main loop, secret lease, "+
			"snapshot orphan sweep). Did the route change? This test is now blind.", senders)
	}
}

func TestTheProbeThatCausedTheIncidentSendsBoth(t *testing.T) {
	// Named directly, so the fix cannot be lost to a refactor that happens to
	// keep the words elsewhere in the file.
	raw, err := os.ReadFile("snapshot_orphan_sweep.go")
	if err != nil {
		t.Fatal(err)
	}
	src := stripGoComments(string(raw))
	for _, want := range []string{
		`"casTrashV": cas.TrashWireVersion`,
		`"secretsV":  secretsCapability()`,
		`addSharedVolumeCapability(body)`,
		`addJuiceFSVolumeCapability(body)`,
		`"runnerKinds": advertisedRunnerKinds()`,
	} {
		if !strings.Contains(src, want) {
			t.Fatalf("snapshot_orphan_sweep.go no longer sends %s — its CP probe retracts the "+
				"capability again", want)
		}
	}
	// It must still NOT send ownedSandboxes: the CP's phantom reaper fires on
	// that field being PRESENT (even empty) and would mark every running VM on
	// the host failed-start. Adding capability fields must not have loosened
	// the rule that makes this probe safe against live VMs.
	if strings.Contains(src, `"ownedSandboxes"`) {
		t.Fatal("the orphan-sweep probe now sends ownedSandboxes — the CP's phantom reaper will " +
			"mark every running VM on this host failed-start")
	}
}
