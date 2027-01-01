package main

import (
	"path/filepath"
	"strings"
	"testing"
)

// Source fences for the host half of the egress-policy replay.
//
// The control plane splices the sandbox's stored policy into every command that
// hands the guest a fresh TAP (apps/api/src/hostCommandPolicy.ts, OP_TAP_CLASS).
// That is worth nothing unless THIS side reads it: a handler that drops the
// `egress` field on the floor boots the guest with no per-sandbox nft chain,
// which is exactly the fail-open the replay exists to close — and it is
// invisible, because the control plane still reports the policy.
//
// Neither half can be exercised here (both need /dev/kvm, root and a bridge),
// so these are source fences over the wiring, in the style of l2iso_test.go.

// Every op whose handler ends up creating a TAP. Mirrors the 'fresh-tap' half
// of OP_TAP_CLASS on the control-plane side; the two lists must not drift.
var freshTapOps = []string{
	"sandbox.create",              // startVM
	"sandbox.restore_clone",       // restoreClone
	"sandbox.start",               // loadAndResume
	"sandbox.restore",             // restoreVM
	"sandbox.clone",               // restoreVM(clone=true)
	"sandbox.resize_boot",         // startVM off the preserved overlay
	"sandbox.restore_from_backup", // startVM off the restored rootfs
}

// caseBody returns the body of `case "<op>":` in the command switch.
func caseBody(t *testing.T, src, op string) string {
	t.Helper()
	start := strings.Index(src, "\tcase \""+op+"\":")
	if start < 0 {
		t.Fatalf("no handler for op %q in the command switch", op)
	}
	rest := src[start+1:]
	if end := strings.Index(rest, "\n\tcase \""); end >= 0 { // next case at the same indent
		rest = rest[:end]
	}
	if end := strings.Index(rest, "\n\tdefault:"); end >= 0 { // last case before the default
		rest = rest[:end]
	}
	return rest
}

// A fresh-TAP handler that ignores the `egress` field silently downgrades a
// locked-down sandbox to open egress on that transition. Parsing it is not
// enough — it has to reach the call that creates the TAP, which is why the
// second assertion is about the ARGUMENT and not about the field existing.
func TestEveryFreshTapHandlerAcceptsTheEgressPolicy(t *testing.T) {
	src := srcOf(t, "main.go")
	for _, op := range freshTapOps {
		body := caseBody(t, src, op)
		if !strings.Contains(body, `json:"egress,omitempty"`) {
			t.Errorf("%s hands the guest a fresh TAP but its payload struct has no egress field — "+
				"a sandbox with a locked-down policy comes back on this path with OPEN egress", op)
		}
		// The egress argument need not be final: restore paths also pass the
		// attachment generation that must be replayed before boot.  Match the
		// parsed payload value itself so adding a later argument cannot make this
		// fail-closed wiring fence report a false negative.
		if !strings.Contains(body, "p.Egress") {
			t.Errorf("%s parses the policy but never hands it to the TAP-creating call; "+
				"the guest boots with no per-sandbox nft chain and the control plane still reports the policy", op)
		}
	}
}

// The policy must travel as an ARGUMENT, never through storage keyed by sandbox
// id.
//
// This was a package-level map: the handler wrote it, the TAP-creating function
// read it, a defer deleted it. The dispatcher runs one goroutine per command and
// dedupes by command ID alone, so two fresh-TAP commands for one sandbox overlap
// (a reconciler-enqueued sandbox.start racing a sandbox.restore) and whichever
// returned first deleted the entry the other had not read yet — that guest booted
// with no nft chain, silently. A generation-guarded compare-and-delete does not
// fix it either: A stages gen1, B stages gen2, B fails early and deletes gen2,
// A's read misses. Any side channel has that shape, because it infers the value's
// lifetime instead of stating it. Fenced here rather than left to review, since
// the reintroduced version would look like a reasonable refactor.
func TestTheEgressPolicyTravelsAsAnArgumentNotASideChannel(t *testing.T) {
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatalf("glob: %v", err)
	}
	if len(files) == 0 {
		t.Fatal("no sources found — this fence would pass vacuously")
	}
	for _, f := range files {
		if f == "egress_replay_test.go" {
			continue // this file names them to ban them
		}
		src := srcOf(t, f)
		for _, banned := range []string{"pendingEgress", "PendingEgress"} {
			if strings.Contains(src, banned) {
				t.Errorf("%s reintroduces %s: a create-time policy stored per sandbox id is lost "+
					"whenever two fresh-TAP commands for that sandbox overlap. Pass it down as a parameter.", f, banned)
			}
		}
	}
}

// funcBody returns the body of a top-level func (its closing brace is the first
// `}` back at column 0).
func funcBody(t *testing.T, src, decl string) string {
	t.Helper()
	i := strings.Index(src, decl)
	if i < 0 {
		t.Fatalf("%s not found", decl)
	}
	body := src[i:]
	if j := strings.Index(body, "\n}\n"); j > 0 {
		body = body[:j]
	}
	return body
}

// Every function that creates a TAP must accept the policy as a parameter and
// apply it before the guest has a live path to the network. A policy installed
// after that has already lost: the guest had unfiltered egress for the width of
// its own boot.
//
// The gate differs by path. The cold/restore paths install the policy before
// cloud-hypervisor is even launched. The warm-fork path (restoreClone) launches
// CH first by necessity — it has to talk to the guest to move it onto its new
// address — but keeps the TAP DETACHED from the bridge until afterwards, so
// there the gate is the bridge join.
func TestTapCreatingPathsApplyThePolicyBeforeTheGuestCanReachTheNetwork(t *testing.T) {
	for _, tc := range []struct{ file, decl, gate string }{
		{"main.go", "func startVMAt(", "startCH("},
		{"pause.go", "func loadAndResumeLocked(", "startCH("},
		{"snapshot.go", "func restoreVMWithSnapshotHeld(", "startCH("},
		{"snapshot.go", "func restoreCloneFrom(", "attachTAPBridge("},
	} {
		fn := funcBody(t, srcOf(t, tc.file), tc.decl)
		// The parameter, not a lookup: nothing else can be raced out from under
		// the call, and it survives being read once per boot-retry attempt.
		if !strings.Contains(fn, "egress *egresspolicy.Wire") {
			t.Errorf("%s %s creates a TAP but does not take the policy as a parameter", tc.file, tc.decl)
			continue
		}
		take := strings.Index(fn, "if egress != nil {")
		apply := strings.Index(fn, "applyEgressPolicyToTap(sandboxID,")
		// prepareTapNetwork takes the policy and applies it before it returns
		// (TestPrepareTapNetwork*); the call itself is then the guard and the apply.
		if prep := strings.Index(fn, "prepareTapNetwork(sandboxID,"); prep >= 0 {
			if call := fn[prep:]; strings.Contains(call[:strings.Index(call, ")")], ", egress,") {
				take, apply = prep, prep
			}
		}
		if take < 0 || apply < 0 {
			t.Errorf("%s %s creates a TAP but never applies the policy it was handed (guard=%d apply=%d)",
				tc.file, tc.decl, take, apply)
			continue
		}
		if apply < take {
			t.Errorf("%s %s applies the policy outside its nil guard", tc.file, tc.decl)
		}
		gate := strings.Index(fn, tc.gate)
		if gate < 0 {
			t.Fatalf("%s %s: gate %q not found — this fence needs updating", tc.file, tc.decl, tc.gate)
		}
		if apply > gate {
			t.Errorf("%s %s applies the policy AFTER %s, leaving the guest unfiltered until it lands",
				tc.file, tc.decl, tc.gate)
		}
	}
}

// A failed apply must fail the boot, never fall through to a running guest with
// no policy: a caller who asked for a locked sandbox and got an open one is
// strictly worse off than one who got an error.
func TestPolicyApplyFailureFailsTheBoot(t *testing.T) {
	// Any of these means the half-configured VM/TAP is being torn down rather
	// than left running with no chain on it.
	cleanups := []string{"teardownTAP(", "stopVM(", "cleanupTap(", "cleanupNet("}
	// The function itself lives in egress.go, so every hit in these three files
	// is a call site.
	for _, file := range []string{"main.go", "pause.go", "snapshot.go"} {
		src := srcOf(t, file)
		calls := strings.Split(src, "applyEgressPolicyToTap(")[1:]
		// prepareTapNetwork applies the policy and tears the TAP down itself when
		// it fails (checked below); its call sites must still abort the boot.
		preps := strings.Split(src, "prepareTapNetwork(")[1:]
		if len(calls) == 0 && len(preps) == 0 {
			t.Errorf("%s: no applyEgressPolicyToTap or prepareTapNetwork call site found — did a boot path lose its policy apply?", file)
		}
		for _, c := range preps {
			block := c
			if len(block) > 400 {
				block = block[:400]
			}
			if !strings.Contains(block, "policyErr") || !strings.Contains(block, "return") {
				t.Errorf("%s: a failed egress apply must abort the boot, not continue with an unfiltered guest:\n%s", file, block)
			}
		}
		for _, c := range calls {
			block := c
			if len(block) > 400 {
				block = block[:400]
			}
			if !strings.Contains(block, "return") {
				t.Errorf("%s: a failed egress apply must abort the boot, not continue with an unfiltered guest:\n%s", file, block)
			}
			if !containsAny(block, cleanups) {
				t.Errorf("%s: a failed egress apply must tear the half-configured VM/TAP down:\n%s", file, block)
			}
		}
	}
	prep := funcBody(t, srcOf(t, "network.go"), "func prepareTapNetwork(")
	if !strings.Contains(prep, "if linkErr != nil || policyErr != nil {\n\t\ttapNet.teardown(tap)") {
		t.Error("prepareTapNetwork must tear the half-configured TAP down when the policy (or the link) fails")
	}
}

func containsAny(s string, subs []string) bool {
	for _, sub := range subs {
		if strings.Contains(s, sub) {
			return true
		}
	}
	return false
}
