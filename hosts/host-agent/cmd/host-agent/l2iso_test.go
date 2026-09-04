package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

// The rule text, the readback verification and the set reconciliation are unit
// tested natively in internal/l2iso. What is tested here is the GLUE: the exec
// sequence, the fail-closed read-back, the disarm path, and source fences on
// the wiring that cannot be exercised without a bridge and root.

type nftRecorder struct {
	cmds    []string
	scripts []string
	// tables maps "<family> <name>" to the JSON `nft -j list table` returns.
	tables  map[string]string
	nextErr map[string]error
}

func newRecorder() *nftRecorder {
	return &nftRecorder{tables: map[string]string{}, nextErr: map[string]error{}}
}

// install swaps the package's exec hooks and restores them on cleanup.
func (r *nftRecorder) install(t *testing.T) {
	t.Helper()
	oldNft, oldScript, oldBrif := runNft, runNftScript, brifDir
	runNft = func(args ...string) ([]byte, error) {
		joined := strings.Join(args, " ")
		if len(args) >= 5 && args[0] == "-j" && args[1] == "list" && args[2] == "table" {
			return []byte(r.tables[args[3]+" "+args[4]]), nil
		}
		r.cmds = append(r.cmds, joined)
		return nil, r.nextErr[joined]
	}
	runNftScript = func(script string) ([]byte, error) {
		r.scripts = append(r.scripts, script)
		return nil, nil
	}
	t.Cleanup(func() {
		runNft, runNftScript, brifDir = oldNft, oldScript, oldBrif
		l2Mu.Lock()
		antispoofInstalled = false
		l2LastUncovered = ""
		managedTaps = map[string]struct{}{}
		l2Mu.Unlock()
	})
}

func (r *nftRecorder) allScripts() string { return strings.Join(r.scripts, "\n") }

// setBrif points brifDir at a temp dir holding one empty file per bridge port.
func setBrif(t *testing.T, ports ...string) {
	t.Helper()
	dir := t.TempDir()
	for _, p := range ports {
		if err := os.WriteFile(filepath.Join(dir, p), nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	brifDir = dir
}

func setVMs(t *testing.T, entries ...*vmEntry) {
	t.Helper()
	vmsMu.Lock()
	old := vms
	vms = map[string]*vmEntry{}
	for i, e := range entries {
		vms[fmt.Sprintf("sbx-%d", i)] = e
	}
	vmsMu.Unlock()
	t.Cleanup(func() {
		vmsMu.Lock()
		vms = old
		vmsMu.Unlock()
	})
}

const bridgeTableJSON = `{"nftables":[
 {"table":{"family":"bridge","name":"pt_l2_v1"}},
 {"set":{"family":"bridge","name":"tap_ip","table":"pt_l2_v1","type":["ifname","ipv4_addr"],"elem":[]}},
 {"set":{"family":"bridge","name":"tap_mac","table":"pt_l2_v1","type":["ifname","ether_addr"],"elem":[]}},
 {"chain":{"family":"bridge","name":"antispoof","table":"pt_l2_v1","type":"filter","hook":"prerouting","prio":-300}},
 {"chain":{"family":"bridge","name":"xtenant","table":"pt_l2_v1","type":"filter","hook":"forward","prio":-200}},
 {"rule":{"family":"bridge","table":"pt_l2_v1","chain":"xtenant","expr":[{"counter":"c_xtenant"},{"drop":null}]}}
]}`

const filterTableJSON = `{"nftables":[
 {"table":{"family":"inet","name":"platinum_filter"}},
 {"chain":{"family":"inet","name":"pt_xtenant","table":"platinum_filter","type":"filter","hook":"forward","prio":-20}},
 {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","expr":[{"counter":"c_xtenant_routed"},{"drop":null}]}}
]}`

// Healthy host: verify-first means no transaction at all. This runs every 30s
// on every host forever, so a churning re-apply would be a real cost.
func TestEnsureL2IsolationSteadyStateIsReadOnly(t *testing.T) {
	r := newRecorder()
	r.install(t)
	r.tables["bridge pt_l2_v1"] = bridgeTableJSON
	r.tables["inet platinum_filter"] = filterTableJSON
	if err := ensureL2Isolation(); err != nil {
		t.Fatalf("ensureL2Isolation on a healthy host: %v", err)
	}
	if len(r.scripts) != 0 {
		t.Fatalf("healthy host must not re-apply: %v", r.scripts)
	}
}

// The apply "succeeds" but the readback shows no drop. The gate must fail:
// this is what stops a host from taking sandboxes while tenants can reach each
// other.
func TestEnsureL2IsolationFailsWhenReadbackLacksDrop(t *testing.T) {
	r := newRecorder()
	r.install(t)
	r.tables["bridge pt_l2_v1"] = `{"nftables":[]}`
	r.tables["inet platinum_filter"] = filterTableJSON
	err := ensureL2Isolation()
	if err == nil || !strings.Contains(err.Error(), "not present after apply") {
		t.Fatalf("expected a read-back failure, got %v", err)
	}
	if len(r.scripts) != 1 || !strings.Contains(r.scripts[0], "add table bridge pt_l2_v1") {
		t.Fatalf("expected exactly one L2 apply, got %v", r.scripts)
	}
}

// A set whose key type changed (a future schema bump) cannot be reconciled by
// `add set` — nft errors, the atomic transaction fails, and a fail-closed gate
// would quarantine every host. It must delete the table, re-apply, and force a
// re-seed before anti-spoof can come back.
func TestEnsureL2IsolationRebuildsOnSchemaDrift(t *testing.T) {
	r := newRecorder()
	r.install(t)
	r.tables["bridge pt_l2_v1"] = strings.Replace(bridgeTableJSON, `["ifname","ipv4_addr"]`, `["ifname","ipv6_addr"]`, 1)
	r.tables["inet platinum_filter"] = filterTableJSON
	l2Mu.Lock()
	antispoofInstalled = true
	l2Mu.Unlock()

	// The rebuild deletes the table; the readback then has to show a good one.
	r.tables["bridge pt_l2_v1"] = r.tables["bridge pt_l2_v1"]
	err := ensureL2Isolation()
	if !strings.Contains(strings.Join(r.cmds, "|"), "delete table bridge pt_l2_v1") {
		t.Fatalf("schema drift must delete the table, cmds=%v (err=%v)", r.cmds, err)
	}
	l2Mu.Lock()
	armed := antispoofInstalled
	l2Mu.Unlock()
	if armed {
		t.Fatal("a rebuild takes the set elements with it; anti-spoof must be forced back to disarmed")
	}
}

// pt_xtenant at the wrong priority: `add chain` will not correct a base chain's
// spec, so it must be deleted and recreated.
func TestEnsureL2IsolationRecreatesDriftedXtenantChain(t *testing.T) {
	r := newRecorder()
	r.install(t)
	r.tables["bridge pt_l2_v1"] = bridgeTableJSON
	r.tables["inet platinum_filter"] = strings.Replace(filterTableJSON, `"prio":-20`, `"prio":7`, 1)
	_ = ensureL2Isolation()
	if !strings.Contains(strings.Join(r.cmds, "|"), "delete chain inet platinum_filter pt_xtenant") {
		t.Fatalf("drifted pt_xtenant must be recreated, cmds=%v", r.cmds)
	}
}

// Coverage false: a bridge port with no binding is a guest this agent cannot
// account for. Anti-spoof must DISARM, not blackhole it.
func TestEnsureAntispoofDisarmsWhenAPortIsUncovered(t *testing.T) {
	r := newRecorder()
	r.install(t)
	r.tables["bridge pt_l2_v1"] = bridgeTableJSON
	setBrif(t, "pt-tap-1", "pt-clo-99")
	setVMs(t, &vmEntry{tapName: "pt-tap-1", ip: "10.42.0.5", mac: "02:42:00:00:00:05"})

	ensureAntispoof()
	scripts := r.allScripts()
	if !strings.Contains(scripts, "flush chain bridge pt_l2_v1 antispoof") {
		t.Fatalf("expected the anti-spoof chain to be emptied, got %q", scripts)
	}
	if strings.Contains(scripts, "add rule bridge pt_l2_v1 antispoof") {
		t.Fatalf("no anti-spoof rule may be installed while a port is uncovered: %q", scripts)
	}
	l2Mu.Lock()
	armed := antispoofInstalled
	l2Mu.Unlock()
	if armed {
		t.Fatal("antispoofInstalled must be false while disarmed")
	}
}

func TestEnsureAntispoofArmsWhenCovered(t *testing.T) {
	r := newRecorder()
	r.install(t)
	// After the apply the readback must show the three rules.
	armedJSON := strings.Replace(bridgeTableJSON,
		`{"rule":{"family":"bridge","table":"pt_l2_v1","chain":"xtenant"`,
		`{"rule":{"family":"bridge","table":"pt_l2_v1","chain":"antispoof","expr":[{"drop":null}]}},
		 {"rule":{"family":"bridge","table":"pt_l2_v1","chain":"antispoof","expr":[{"drop":null}]}},
		 {"rule":{"family":"bridge","table":"pt_l2_v1","chain":"antispoof","expr":[{"drop":null}]}},
		 {"rule":{"family":"bridge","table":"pt_l2_v1","chain":"xtenant"`, 1)
	r.tables["bridge pt_l2_v1"] = armedJSON
	setBrif(t, "pt-tap-1")
	setVMs(t, &vmEntry{tapName: "pt-tap-1", ip: "10.42.0.5", mac: "02:42:00:00:00:05"})

	ensureAntispoof()
	scripts := r.allScripts()
	if strings.Count(scripts, "add rule bridge pt_l2_v1 antispoof") != 3 {
		t.Fatalf("expected the three anti-spoof rules, got %q", scripts)
	}
	l2Mu.Lock()
	armed := antispoofInstalled
	l2Mu.Unlock()
	if !armed {
		t.Fatal("antispoofInstalled must be true after a verified apply")
	}
	// The elements for the running VM must have been seeded.
	joined := strings.Join(r.cmds, "|")
	if !strings.Contains(joined, `add element bridge pt_l2_v1 tap_ip { "pt-tap-1" . 10.42.0.5 }`) {
		t.Fatalf("tap_ip element not seeded: %v", r.cmds)
	}
	if !strings.Contains(joined, `add element bridge pt_l2_v1 tap_mac { "pt-tap-1" . 02:42:00:00:00:05 }`) {
		t.Fatalf("tap_mac element not seeded: %v", r.cmds)
	}
}

func TestEnsureAntispoofArmsOnIdleHostWithoutBridge(t *testing.T) {
	r := newRecorder()
	r.install(t)
	armedJSON := strings.Replace(bridgeTableJSON,
		`{"rule":{"family":"bridge","table":"pt_l2_v1","chain":"xtenant"`,
		`{"rule":{"family":"bridge","table":"pt_l2_v1","chain":"antispoof","expr":[{"drop":null}]}},
		 {"rule":{"family":"bridge","table":"pt_l2_v1","chain":"antispoof","expr":[{"drop":null}]}},
		 {"rule":{"family":"bridge","table":"pt_l2_v1","chain":"antispoof","expr":[{"drop":null}]}},
		 {"rule":{"family":"bridge","table":"pt_l2_v1","chain":"xtenant"`, 1)
	r.tables["bridge pt_l2_v1"] = armedJSON
	brifDir = filepath.Join(t.TempDir(), "missing-brif")
	setVMs(t)

	ensureAntispoof()

	if strings.Count(r.allScripts(), "add rule bridge pt_l2_v1 antispoof") != 3 {
		t.Fatalf("idle host must install the three anti-spoof rules, got %q", r.allScripts())
	}
	l2Mu.Lock()
	armed := antispoofInstalled
	l2Mu.Unlock()
	if !armed {
		t.Fatal("idle host must report anti-spoof armed")
	}
}

func TestEnsureAntispoofDoesNotArmWhenBridgeIsMissingWithRunningVM(t *testing.T) {
	r := newRecorder()
	r.install(t)
	r.tables["bridge pt_l2_v1"] = bridgeTableJSON
	brifDir = filepath.Join(t.TempDir(), "missing-brif")
	setVMs(t, &vmEntry{tapName: "pt-tap-1", ip: "10.42.0.5", mac: "02:42:00:00:00:05"})

	ensureAntispoof()

	if strings.Contains(r.allScripts(), "add rule bridge pt_l2_v1 antispoof") {
		t.Fatalf("missing bridge with a running VM must not arm anti-spoof: %q", r.allScripts())
	}
	l2Mu.Lock()
	armed := antispoofInstalled
	l2Mu.Unlock()
	if armed {
		t.Fatal("missing bridge with a running VM must remain unarmed")
	}
}

func TestEnsureAntispoofKeepsManagedTapCoveredBeforeVMRegistration(t *testing.T) {
	r := newRecorder()
	r.install(t)
	armedJSON := strings.Replace(bridgeTableJSON,
		`"elem":[]`, `"elem":[{"concat":["pt-tap-1","10.42.0.5"]}]`, 1)
	armedJSON = strings.Replace(armedJSON,
		`{"rule":{"family":"bridge","table":"pt_l2_v1","chain":"xtenant"`,
		`{"rule":{"family":"bridge","table":"pt_l2_v1","chain":"antispoof","expr":[{"drop":null}]}},
		 {"rule":{"family":"bridge","table":"pt_l2_v1","chain":"antispoof","expr":[{"drop":null}]}},
		 {"rule":{"family":"bridge","table":"pt_l2_v1","chain":"antispoof","expr":[{"drop":null}]}},
		 {"rule":{"family":"bridge","table":"pt_l2_v1","chain":"xtenant"`, 1)
	r.tables["bridge pt_l2_v1"] = armedJSON
	setBrif(t)
	setVMs(t)
	l2Mu.Lock()
	managedTaps["pt-tap-1"] = struct{}{}
	l2Mu.Unlock()

	ensureAntispoof()

	l2Mu.Lock()
	armed := antispoofInstalled
	l2Mu.Unlock()
	if !armed {
		t.Fatal("a managed TAP with an IP binding must keep anti-spoof armed")
	}
}

func TestEnsureAntispoofDisarmsWhenManagedTapHasNoIPBinding(t *testing.T) {
	r := newRecorder()
	r.install(t)
	r.tables["bridge pt_l2_v1"] = bridgeTableJSON
	setBrif(t)
	setVMs(t)
	l2Mu.Lock()
	managedTaps["pt-tap-1"] = struct{}{}
	l2Mu.Unlock()

	ensureAntispoof()

	if !strings.Contains(r.allScripts(), "flush chain bridge pt_l2_v1 antispoof") {
		t.Fatalf("a managed TAP without an IP binding must disarm anti-spoof: %q", r.allScripts())
	}
}

// PT_L2_ISOLATION=audit downgrades ONLY the anti-spoof verdicts. The two
// cross-tenant drops are unconditional in both modes.
func TestAuditModeKeepsCrossTenantDrops(t *testing.T) {
	t.Setenv("PT_L2_ISOLATION", "audit")
	if l2Mode() != l2iso.ModeAudit {
		t.Fatalf("l2Mode() = %q", l2Mode())
	}
	if !strings.Contains(l2iso.L2Ruleset(), "counter name c_xtenant drop") {
		t.Fatal("the switched cross-tenant drop must not depend on the mode")
	}
	if !strings.Contains(l2iso.L3Ruleset(), "counter name c_xtenant_routed drop") {
		t.Fatal("the routed cross-tenant drop must not depend on the mode")
	}
}

func TestDelTapElemsRemovesEveryElementForThatTap(t *testing.T) {
	r := newRecorder()
	r.install(t)
	r.tables["bridge pt_l2_v1"] = `{"nftables":[
	 {"set":{"family":"bridge","name":"tap_ip","table":"pt_l2_v1","type":["ifname","ipv4_addr"],
	   "elem":[{"concat":["pt-tap-1","10.42.0.5"]},{"concat":["pt-tap-1","10.42.0.9"]},{"concat":["pt-tap-2","10.42.0.6"]}]}},
	 {"set":{"family":"bridge","name":"tap_mac","table":"pt_l2_v1","type":["ifname","ether_addr"],
	   "elem":[{"concat":["pt-tap-1","02:42:00:00:00:05"]}]}}
	]}`
	delTapElems("pt-tap-1")
	joined := strings.Join(r.cmds, "|")
	for _, want := range []string{
		`delete element bridge pt_l2_v1 tap_ip { "pt-tap-1" . 10.42.0.5 }`,
		`delete element bridge pt_l2_v1 tap_ip { "pt-tap-1" . 10.42.0.9 }`,
		`delete element bridge pt_l2_v1 tap_mac { "pt-tap-1" . 02:42:00:00:00:05 }`,
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("missing %q in %v", want, r.cmds)
		}
	}
	if strings.Contains(joined, "pt-tap-2") {
		t.Fatalf("another TAP's element was deleted: %v", r.cmds)
	}
}

// ---------------------------------------------------------------------------
// source fences: wiring that needs a bridge and root to exercise for real
// ---------------------------------------------------------------------------

func srcOf(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(name)
	if err != nil {
		t.Fatalf("read %s: %v", name, err)
	}
	return string(b)
}

// PHASE A is in the capability check (fail-closed, gates schedulability).
// PHASE B must NOT be: it runs before recoverRunningVMs, so arming anti-spoof
// there would evaluate every already-running guest against empty sets.
func TestCapabilityGuardInstallsIsolationButNeverArmsAntispoof(t *testing.T) {
	src := srcOf(t, "capabilities.go")
	if !strings.Contains(src, "if err := ensureL2Isolation(); err != nil {") {
		t.Fatal("verifyRuntimeCapabilities must call ensureL2Isolation() as a hard gate")
	}
	if strings.Contains(src, "ensureAntispoof(") {
		t.Fatal("the capability check must NEVER arm anti-spoof: it runs before recoverRunningVMs, so the sets are empty")
	}
}

func TestAntispoofArmedOnlyAfterRecovery(t *testing.T) {
	src := srcOf(t, "main.go")
	rec := strings.Index(src, "\trecoverRunningVMs()")
	arm := strings.Index(src, "\tensureAntispoof()")
	if rec < 0 || arm < 0 {
		t.Fatalf("recoverRunningVMs / ensureAntispoof call sites not found (rec=%d arm=%d)", rec, arm)
	}
	if arm < rec {
		t.Fatal("ensureAntispoof must run AFTER recoverRunningVMs, or every recovered guest is blackholed")
	}
	if !strings.Contains(src, `defer guard("ensureAntispoof")`) {
		t.Fatal("anti-spoof needs a periodic re-reconcile so a late-adopted VM re-arms it")
	}
}

// The binding has to exist before the TAP joins the bridge, and the historic
// master-then-up order on the hot spawn path must not be disturbed (see the
// EBUSY note in network.go's header).
func TestSetupTAPBindsBeforeBridgeJoin(t *testing.T) {
	src := srcOf(t, "network.go")
	fn := src[strings.Index(src, "func setupTAP("):]
	fn = fn[:strings.Index(fn, "\n}\n")]
	bind := strings.Index(fn, "stageTapBindings(")
	master := strings.Index(fn, `"master", bridgeName`)
	up := strings.Index(fn, `"up"`)
	if bind < 0 || master < 0 || up < 0 {
		t.Fatalf("setupTAP shape changed (bind=%d master=%d up=%d)", bind, master, up)
	}
	if bind > master {
		t.Fatal("setupTAP must register the TAP's addresses BEFORE it joins the bridge")
	}
	if master > up {
		t.Fatal("setupTAP must keep the master-before-up order (EBUSY history on the burst spawn path)")
	}
	if !strings.Contains(src, "releaseTapBindings(tapName)") {
		t.Fatal("teardownTAP must release the TAP registry entry and nft bindings")
	}
}

func TestOrphanTapSweepReleasesSecurityRegistries(t *testing.T) {
	src := srcOf(t, "reaper.go")
	start := strings.Index(src, "func sweepOrphanTaps()")
	if start < 0 {
		t.Fatal("sweepOrphanTaps not found")
	}
	fn := src[start:]
	end := strings.Index(fn, "\n}\n")
	if end < 0 {
		t.Fatal("sweepOrphanTaps body not found")
	}
	fn = fn[:end]
	if !strings.Contains(fn, "teardownTAP(name)") {
		t.Fatal("orphan TAP cleanup must release managedTaps, nft bindings, and proxy state through teardownTAP")
	}
	if !strings.Contains(fn, "ensureAntispoof()") {
		t.Fatal("orphan TAP cleanup must immediately recompute anti-spoof capability")
	}
}

// The clone joins the bridge while the guest may still be sourcing from the
// snapshot's baked address, and verifyGuestOnIP is a hard gate immediately
// after. Both addresses must be bound or the clone fails.
func TestClonePathBindsBakedAndNewAddress(t *testing.T) {
	src := srcOf(t, "snapshot.go")
	i := strings.Index(src, "binds := []l2iso.Binding{{IP: newIP, MAC: newMac}}")
	if i < 0 {
		t.Fatal("clone attach must bind the new address")
	}
	tail := src[i : i+600]
	if !strings.Contains(tail, "l2iso.MACToIP(meta.GuestMac)") || !strings.Contains(tail, "attachTAPBridge(tapName, binds...)") {
		t.Fatalf("clone attach must also bind the snapshot's baked address:\n%s", tail)
	}
	if !strings.Contains(src, "l2iso.MACToIP(oldMac)") {
		t.Fatal("the fork path must bind the parent snapshot's baked address too")
	}
}
