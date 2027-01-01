package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// Source fences for the boot ORDER and the wiring the credential path depends
// on. None of this can be exercised for real here — it needs /dev/kvm, root, a
// bridge and a live control plane — so, in the style of egress_replay_test.go
// and l2iso_test.go, these assert on the source.

// ---------------------------------------------------------------------------
// boot order
// ---------------------------------------------------------------------------

// mainOffsets returns the byte offset of each boot step's call site in main(),
// failing the test if any of them is missing. Offsets inside one function body
// are a valid ordering proxy because main() is straight-line code.
func mainOffsets(t *testing.T, steps ...string) []int {
	t.Helper()
	src := srcOf(t, "main.go")
	m := src[strings.Index(src, "\nfunc main() {"):]
	out := make([]int, len(steps))
	for i, s := range steps {
		idx := strings.Index(m, s)
		if idx < 0 {
			t.Fatalf("main() has no call to %s", s)
		}
		out[i] = idx
	}
	return out
}

// THE ORDERING THAT MATTERS, and what breaks if it is disturbed:
//
//	recoverRunningVMs      populates vms[]; nothing below has a TAP or an IP
//	                       without it.
//	recoverEgressPolicies  needs vms[]. Must precede pollLoop, which starts
//	                       executing commands against these same sandboxes.
//	ensureAntispoof        must stay after recovery (l2iso.go) or it evaluates
//	                       every running guest against empty sets.
//	hydrateSecretLeases    needs a proxy entry, a bound listener and armed
//	                       anti-spoof — i.e. everything above — because the
//	                       health gate requires all three, so a lease armed
//	                       earlier is zeroized by its own first health check.
//	pollLoop               last.
func TestBootOrderPutsRehydrationBeforeThePollLoop(t *testing.T) {
	off := mainOffsets(t,
		"\trecoverRunningVMs()",
		"\trecoverEgressPolicies()",
		"\tensureAntispoof()",
		"\thydrateSecretLeases(ctx)",
		"\tpollLoop(ctx)",
	)
	rec, egress, anti, secrets, poll := off[0], off[1], off[2], off[3], off[4]

	if egress < rec {
		t.Fatal("recoverEgressPolicies runs BEFORE recoverRunningVMs — vms[] is empty there, so it has no TAP or address to re-apply a policy to")
	}
	if egress > poll {
		t.Fatal("recoverEgressPolicies runs AFTER pollLoop — every proxied sandbox blackholes until the first command happens to re-apply its policy")
	}
	if anti < rec {
		t.Fatal("ensureAntispoof must stay after recoverRunningVMs")
	}
	if secrets < egress {
		t.Fatal("hydrateSecretLeases runs before recoverEgressPolicies — the health gate needs a proxy entry and a bound listener, so every lease it arms is zeroized by its own first health check")
	}
	if secrets < anti {
		t.Fatal("hydrateSecretLeases runs before ensureAntispoof — condition 6 of the health gate would be false for every lease it arms")
	}
	if secrets > poll {
		t.Fatal("hydrateSecretLeases runs after pollLoop; commands start arriving for sandboxes that are still failing closed")
	}
}

// PR_SET_DUMPABLE must be cleared before anything that could produce a core
// file or expose /proc/self/mem, which in practice means before the agent does
// any work at all.
func TestProcessHardeningRunsAtTheTopOfMain(t *testing.T) {
	off := mainOffsets(t, "\tacquireSingletonLock()", "secretsBootHardening()", "\trecoverRunningVMs()")
	if off[1] < off[0] {
		t.Fatal("secretsBootHardening runs before the singleton lock; two agents would race on the arena")
	}
	if off[1] > off[2] {
		t.Fatal("secretsBootHardening runs after recovery — PR_SET_DUMPABLE must be cleared before the process does anything a core dump could capture")
	}
	src := srcOf(t, "secretlease.go")
	fn := funcBody(t, src, "func secretsBootHardening() error {")
	for _, need := range []string{"setNotDumpable()", "/proc/self/limits", "parseCoreLimit", "arenaInit()"} {
		if !strings.Contains(fn, need) {
			t.Errorf("secretsBootHardening does not do %s", need)
		}
	}
}

// ---------------------------------------------------------------------------
// zeroize triggers that live outside secretlease.go
// ---------------------------------------------------------------------------

func TestTeardownAndStopZeroize(t *testing.T) {
	td := funcBody(t, srcOf(t, "vm_end.go"), "func endVMWithin(")
	z := strings.Index(td, "zeroizeSandbox(")
	early := strings.Index(td, "if e == nil {\n\t\treturn nil")
	if z < 0 {
		t.Fatal("endVM does not zeroize — a stopped or deleted sandbox would keep its credential in host memory")
	}
	if z > early {
		t.Fatal("endVM zeroizes AFTER the early return of a sandbox without a VM here; a stopped-then-deleted box takes exactly that path")
	}

	stop := caseBody(t, srcOf(t, "main.go"), "sandbox.stop")
	zs := strings.Index(stop, "zeroizeSandbox(")
	ps := strings.Index(stop, "pauseAndSave(")
	if zs < 0 {
		t.Fatal("sandbox.stop does not zeroize")
	}
	if ps >= 0 && zs > ps {
		t.Fatal("sandbox.stop zeroizes after pauseAndSave — the memory snapshot is written while the credential is still armed")
	}
}

func TestGracefulShutdownZeroizes(t *testing.T) {
	src := srcOf(t, "main.go")
	if !strings.Contains(src, `defer zeroizeAllSecrets(`) {
		t.Fatal("main() has no shutdown zeroize")
	}
	loop := funcBody(t, srcOf(t, "secretlease.go"), "func secretLeaseLoop(ctx context.Context) {")
	if !strings.Contains(loop, "case <-ctx.Done():") || !strings.Contains(loop, "zeroizeAllSecrets(") {
		t.Fatal("secretLeaseLoop does not zeroize on context cancellation")
	}
}

// ---------------------------------------------------------------------------
// what must never be logged
// ---------------------------------------------------------------------------

// A placeholder is a bearer capability for its sandbox and a value is the
// credential. Neither may reach a log line, an audit row or a command result.
// Policy.Fingerprint() embeds header values verbatim, so it is out too.
func TestNoCredentialMaterialIsLogged(t *testing.T) {
	for _, file := range []string{"secretlease.go", "sealing.go"} {
		src := srcOf(t, file)
		for _, line := range strings.Split(src, "\n") {
			l := strings.TrimSpace(line)
			if !strings.Contains(l, "log.Printf(") && !strings.Contains(l, "captureErr(") {
				continue
			}
			for _, bad := range []string{"arenaValue(", ".Placeholder", ".Fingerprint()", "placeholder,", "b.view.Allow"} {
				if strings.Contains(l, bad) {
					t.Errorf("%s logs %s:\n\t%s", file, bad, l)
				}
			}
		}
	}
}

// ---------------------------------------------------------------------------
// the arena's production allocator
// ---------------------------------------------------------------------------

// The tests substitute an unpinned allocator so they can run in a container
// with a small RLIMIT_MEMLOCK. This fence is what stops that substitution from
// ever becoming the production default.
func TestProductionArenaIsThePinnedOne(t *testing.T) {
	src := srcOf(t, "secretlease.go")
	if !strings.Contains(src, "var secretMemAllocFn = secretMemAlloc") {
		t.Fatal("the arena's default allocator is no longer secretMemAlloc — credentials would sit in pageable, KSM-mergeable, core-dumpable memory")
	}
	linux := srcOf(t, "secretmem_linux.go")
	for _, need := range []string{"unix.Mlock(", "MADV_UNMERGEABLE", "MADV_DONTFORK", "MADV_DONTDUMP", "PR_SET_DUMPABLE"} {
		if !strings.Contains(linux, need) {
			t.Errorf("secretmem_linux.go does not apply %s", need)
		}
	}
	// MADV_UNMERGEABLE specifically: ksm.go turns KSM on host-wide and tunes it
	// aggressively, so without this a credential page is a dedup side channel.
	if !strings.Contains(srcOf(t, "ksm.go"), "/sys/kernel/mm/ksm/run") {
		t.Fatal("ksm.go no longer enables KSM — if that is intentional, the MADV_UNMERGEABLE rationale needs updating, not deleting")
	}
}

// ---------------------------------------------------------------------------
// egress rehydration
// ---------------------------------------------------------------------------

// An id the control plane did not answer for must be left ALONE. Reading an
// incomplete answer as "no policy anywhere" would tear down live enforcement.
func TestRehydrationOnlyActsOnIdsTheControlPlaneAnsweredFor(t *testing.T) {
	src := srcOf(t, "egress.go")
	fn := funcBody(t, src, "func rehydrateEgressFor(")
	if !strings.Contains(fn, "for _, it := range resp.Policies {") {
		t.Fatal("rehydrateEgressFor must iterate the ANSWER, not the request — iterating the request treats an omission as 'no policy'")
	}
	if !strings.Contains(fn, "t, ok := targets[it.SandboxID]") || !strings.Contains(fn, "continue // the CP answered for something this host is not running") {
		t.Fatal("rehydrateEgressFor must ignore ids this host is not running")
	}
	if !strings.Contains(fn, "if it.Egress == nil {") || !strings.Contains(fn, "clearEgressPolicyFromTap(") ||
		!strings.Contains(fn, "applyEgressPolicyToTapGated(") {
		t.Fatal("an explicit `egress: null` must clear the TAP instead of parsing an invalid empty Wire — otherwise ordinary recovered VMs stay unhydrated forever")
	}
	if !strings.Contains(fn, "markPolicyHydrated(it.SandboxID)") {
		t.Fatal("a re-applied policy must clear its half of the hydration gate, or the sandbox fails closed forever")
	}
	if !strings.Contains(fn, "go syncGuestCA(it.SandboxID)") {
		t.Fatal("recovered secret sandboxes wait for the slow liveness heartbeat instead of acknowledging their persisted CA immediately")
	}
	// A failed apply must NOT mark the sandbox hydrated.
	failIdx := strings.Index(fn, "failed++")
	markIdx := strings.Index(fn, "markPolicyHydrated(")
	if failIdx < 0 || markIdx < 0 || failIdx > markIdx {
		t.Fatal("a failed apply must count as unresolved and skip markPolicyHydrated (fail closed)")
	}
}

func TestGuestCATrustStaysPendingUntilTheGuestOperationSucceeds(t *testing.T) {
	fn := funcBody(t, srcOf(t, "egress.go"), "func syncGuestCA(sandboxID string) {")
	install := strings.Index(fn, "err := installCAInGuest(sandboxID, ca)")
	clear := strings.Index(fn, "current.caPending = false")
	if install < 0 || clear < 0 || clear < install {
		t.Fatal("syncGuestCA clears caPending before installCAInGuest succeeds — the lease can arm against unacknowledged trust")
	}
	if !strings.Contains(fn, "e.caSyncing = true") || !strings.Contains(fn, "current.caSyncing = false") {
		t.Fatal("concurrent recovery/ready callbacks can run duplicate CA sync operations")
	}
}

func TestWarmRestoreOverlapsCATrustWithMandatoryNetworkReadiness(t *testing.T) {
	fn := funcBody(t, srcOf(t, "snapshot.go"), "func restoreCloneFrom(")
	start := strings.Index(fn, "go func() { done <- installCAInGuest(sandboxID, guestCA) }()")
	reconfigure := strings.Index(fn, "setGuestMAC(sandboxID, newMac)")
	verify := strings.Index(fn, "verifyGuestOnIP(")
	wait := strings.Index(fn, "if err := <-caInstall; err != nil")
	ready := strings.Index(fn, "markGuestCAReady(sandboxID, guestCA)")
	if start < 0 || reconfigure < 0 || verify < 0 || wait < 0 || ready < 0 {
		t.Fatal("warm restore is missing the concurrent CA install/readiness join")
	}
	if start > reconfigure {
		t.Fatal("warm restore starts CA installation after network reconfiguration, recreating a serial readiness phase")
	}
	if wait < verify {
		t.Fatal("warm restore waits for CA before mandatory IP verification instead of overlapping them")
	}
	if ready < wait {
		t.Fatal("warm restore publishes CA readiness before the guest install completed")
	}

	restoreCase := caseBody(t, srcOf(t, "main.go"), "sandbox.restore_clone")
	if strings.Contains(restoreCase, "syncGuestCA(") {
		t.Fatal("restore_clone performs a second synchronous CA install after restoreClone already joined it")
	}
}

func TestTapTeardownPreservesDurableCATrustProofForResume(t *testing.T) {
	fn := funcBody(t, srcOf(t, "egress.go"), "func releaseEgressProxyStateByTap(")
	if !strings.Contains(fn, "releaseSandboxCAHandle(sandboxID)") {
		t.Fatal("TAP teardown forgets the durable CA marker, so every stop→start repeats a live guest trust install")
	}
	if strings.Contains(fn, "forgetSandboxCA(sandboxID)") {
		t.Fatal("TAP teardown removes the durable CA marker needed by stop→start")
	}
}

func TestRehydrationBatchesAndRetries(t *testing.T) {
	src := srcOf(t, "egress.go")
	if !strings.Contains(src, "const egressPolicyBatchMax = 256") {
		t.Fatal("the canonical-policy request must be batched; the tradeoff note promises ≤256 ids")
	}
	fn := funcBody(t, src, "func retryEgressRehydration() {")
	if !strings.Contains(fn, "pendingHydrationIDs()") {
		t.Fatal("the retry must re-read the pending set, not re-mark every recovered VM")
	}
	if !strings.Contains(fn, "markPolicyHydrated(id)") || !strings.Contains(fn, "markLeaseHydrated(id)") {
		t.Fatal("a VM that disappears while the retry runs must be dropped from the pending set, or the loop never ends")
	}
}

// The wire shape the control plane half has to implement.
func TestRehydrationPostsTheAgreedShape(t *testing.T) {
	oldID, oldURL := hostID, cpURL
	hostID = "host_rh"
	defer func() { hostID, cpURL = oldID, oldURL }()

	var path string
	var body struct {
		SandboxIDs []string `json:"sandboxIds"`
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path = r.URL.Path
		_ = json.NewDecoder(r.Body).Decode(&body)
		_, _ = w.Write([]byte(`{"policies":[]}`))
	}))
	defer srv.Close()
	cpURL = srv.URL

	rehydrateEgressFor([]string{"sbx_1", "sbx_2"}, map[string]tapTarget{})
	if path != "/internal/hosts/host_rh/egress-policies" {
		t.Fatalf("posted to %q, want /internal/hosts/:hostId/egress-policies", path)
	}
	if len(body.SandboxIDs) != 2 || body.SandboxIDs[0] != "sbx_1" {
		t.Fatalf("request body = %+v, want {sandboxIds:[sbx_1 sbx_2]}", body)
	}
}

// Boot rehydration only covers vms[] at boot. A VM tracked later (a held VM
// adopted by the retry loop, or one rebuilt from disk on demand) must fail
// closed from the moment it is tracked and get its policy re-applied.
func TestLateAdoptionFailsClosedAndRehydrates(t *testing.T) {
	body := funcBody(t, srcOf(t, "recovery_pending.go"), "func adopt(sandboxID string, v *vmEntry, was *pendingVM) bool {")
	mark := strings.Index(body, "markAdoptedUnhydrated(")
	track := strings.Index(body, "trackVMLocked(")
	rehydrate := strings.Index(body, "rehydrateAdoptedVM(")
	if mark < 0 || track < 0 || rehydrate < 0 || mark > track || rehydrate < track {
		t.Error("a late-adopted VM must be marked unhydrated before it is tracked and rehydrated after it")
	}
	if one := funcBody(t, srcOf(t, "main.go"), "func recoverOneFromDisk("); !strings.Contains(one, "adopt(sandboxID, v, nil)") {
		t.Error("a VM rebuilt from disk on demand must go through adopt")
	}
}
