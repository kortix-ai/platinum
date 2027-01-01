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
	ipCmds  []string
	// tables maps "<family> <name>" to the JSON `nft -j list table` returns.
	tables  map[string]string
	nextErr map[string]error
	// deleteBatchErr fails a `nft -f -` batch of element deletes.
	deleteBatchErr error
	// addBatchErr fails a `nft -f -` batch of element adds.
	addBatchErr error
}

func newRecorder() *nftRecorder {
	return &nftRecorder{tables: map[string]string{}, nextErr: map[string]error{}}
}

// install swaps the package's exec hooks and restores them on cleanup.
func (r *nftRecorder) install(t *testing.T) {
	t.Helper()
	oldNative := tryNativeTapBindings
	tryNativeTapBindings = func(string, []tapBindingAdd) error { return fmt.Errorf("exercise nft fallback") }
	oldNft, oldScript, oldBrif, oldRA := runNft, runNftScript, brifDir, bridgeAcceptRA
	oldDetect, oldIP, oldUplink := detectIP6Uplink, runIP, guestIP6Uplink
	bridgeAcceptRA = filepath.Join(t.TempDir(), "accept_ra") // absent: a host with no bridge yet
	oldNeighRoot := bridgeNeighRoot
	bridgeNeighRoot = t.TempDir() // no pt-br0 under it: ensureBridgeNeighProbe leaves the real /proc alone
	// Guest IPv6 OFF unless a test turns it on: no uplink, no bridge.
	detectIP6Uplink = func() (string, string) { return "", "test host has no IPv6 uplink" }
	runIP = func(args ...string) ([]byte, error) {
		r.ipCmds = append(r.ipCmds, strings.Join(args, " "))
		return nil, fmt.Errorf("no bridge in tests")
	}
	guestIP6Uplink = ""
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
		if r.deleteBatchErr != nil && strings.HasPrefix(script, "delete element") {
			return nil, r.deleteBatchErr
		}
		if r.addBatchErr != nil && strings.HasPrefix(script, "add element") {
			return nil, r.addBatchErr
		}
		return nil, nil
	}
	t.Cleanup(func() {
		tryNativeTapBindings = oldNative
		runNft, runNftScript, brifDir, bridgeAcceptRA = oldNft, oldScript, oldBrif, oldRA
		bridgeNeighRoot = oldNeighRoot
		detectIP6Uplink, runIP, guestIP6Uplink = oldDetect, oldIP, oldUplink
		l2Mu.Lock()
		antispoofInstalled = false
		antispoofExempt = nil
		l2LastUncovered = ""
		managedTaps = map[string]struct{}{}
		l2Mu.Unlock()
	})
}

func (r *nftRecorder) allScripts() string { return strings.Join(r.scripts, "\n") }

// everything is every command the recorder saw, single ones and batches.
func (r *nftRecorder) everything() string { return strings.Join(r.cmds, "|") + "|" + r.allScripts() }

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

// A healthy host as the CURRENT install script leaves it: peer set, peer accept
// ahead of the drop, then the drop.
const bridgeTableJSON = `{"nftables":[
 {"table":{"family":"bridge","name":"pt_l2_v1"}},
 {"set":{"family":"bridge","name":"tap_ip","table":"pt_l2_v1","type":["ifname","ipv4_addr"],"elem":[]}},
 {"set":{"family":"bridge","name":"tap_mac","table":"pt_l2_v1","type":["ifname","ether_addr"],"elem":[]}},
 {"set":{"family":"bridge","name":"tap_ip6","table":"pt_l2_v1","type":["ifname","ipv6_addr"],"elem":[]}},
 {"set":{"family":"bridge","name":"peer_pairs","table":"pt_l2_v1","type":["ifname","ifname"]}},
 {"chain":{"family":"bridge","name":"antispoof","table":"pt_l2_v1","type":"filter","hook":"prerouting","prio":-300}},
 {"chain":{"family":"bridge","name":"xtenant","table":"pt_l2_v1","type":"filter","hook":"forward","prio":-200}},
 {"rule":{"family":"bridge","table":"pt_l2_v1","chain":"xtenant","expr":[{"match":{"op":"==","left":{"concat":[{"meta":{"key":"iifname"}},{"meta":{"key":"oifname"}}]},"right":"@peer_pairs"}},{"counter":"c_peer"},{"accept":null}]}},
 {"rule":{"family":"bridge","table":"pt_l2_v1","chain":"xtenant","expr":[{"counter":"c_xtenant"},{"drop":null}]}}
]}`

// pt_xtenant as this agent leaves it with guest IPv6 OFF: the tagged rules,
// verbatim from nft v1.0.9 (see internal/l2iso's fixtures).
const filterTableJSON = `{"nftables":[
 {"table":{"family":"inet","name":"platinum_filter"}},
 {"set":{"family":"inet","name":"peer_ips","table":"platinum_filter","type":["ipv4_addr","ipv4_addr"]}},
 {"chain":{"family":"inet","name":"pt_xtenant","table":"platinum_filter","type":"filter","hook":"forward","prio":-20}},
 {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","expr":[{"match":{"op":"==","left":{"concat":[{"payload":{"protocol":"ip","field":"saddr"}},{"payload":{"protocol":"ip","field":"daddr"}}]},"right":"@peer_ips"}},{"counter":"c_peer_routed"},{"accept":null}]}},
 {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","comment":"pt-ip6 f8f6f741","expr":[{"match":{"op":"==","left":{"meta":{"key":"iifname"}},"right":"pt-br0"}},{"match":{"op":"==","left":{"payload":{"protocol":"ip6","field":"saddr"}},"right":{"prefix":{"addr":"fd11:17ec:184c::","len":64}}}},{"counter":"c_ip6_fwd"},{"reject":{"type":"icmpv6","expr":"admin-prohibited"}}]}},
 {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","comment":"pt-ip6 f8f6f741","expr":[{"match":{"op":"==","left":{"meta":{"key":"nfproto"}},"right":"ipv6"}},{"match":{"op":"==","left":{"meta":{"key":"iifname"}},"right":"pt-br0"}},{"counter":"c_ip6_fwd"},{"drop":null}]}},
 {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","comment":"pt-ip6 f8f6f741","expr":[{"match":{"op":"==","left":{"meta":{"key":"nfproto"}},"right":"ipv6"}},{"match":{"op":"==","left":{"meta":{"key":"oifname"}},"right":"pt-br0"}},{"counter":"c_ip6_fwd"},{"drop":null}]}},
 {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","expr":[{"counter":"c_xtenant_routed"},{"drop":null}]}}
]}`

// The #1490 chain every prod host runs until this agent rolls: the same drops,
// untagged, and no refusal for the guest prefix.
const ip6GateFilterJSON = `{"nftables":[
 {"table":{"family":"inet","name":"platinum_filter"}},
 {"set":{"family":"inet","name":"peer_ips","table":"platinum_filter","type":["ipv4_addr","ipv4_addr"]}},
 {"chain":{"family":"inet","name":"pt_xtenant","table":"platinum_filter","type":"filter","hook":"forward","prio":-20}},
 {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","expr":[{"match":{"op":"==","left":{"concat":[{"payload":{"protocol":"ip","field":"saddr"}},{"payload":{"protocol":"ip","field":"daddr"}}]},"right":"@peer_ips"}},{"counter":"c_peer_routed"},{"accept":null}]}},
 {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","expr":[{"match":{"op":"==","left":{"meta":{"key":"nfproto"}},"right":"ipv6"}},{"match":{"op":"==","left":{"meta":{"key":"iifname"}},"right":"pt-br0"}},{"counter":"c_ip6_fwd"},{"drop":null}]}},
 {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","expr":[{"match":{"op":"==","left":{"meta":{"key":"nfproto"}},"right":"ipv6"}},{"match":{"op":"==","left":{"meta":{"key":"oifname"}},"right":"pt-br0"}},{"counter":"c_ip6_fwd"},{"drop":null}]}},
 {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","expr":[{"counter":"c_xtenant_routed"},{"drop":null}]}}
]}`

// Every prod host on 2026-10-08: peering in place, no IPv6 gate.
const preIP6FilterJSON = `{"nftables":[
 {"table":{"family":"inet","name":"platinum_filter"}},
 {"set":{"family":"inet","name":"peer_ips","table":"platinum_filter","type":["ipv4_addr","ipv4_addr"]}},
 {"chain":{"family":"inet","name":"pt_xtenant","table":"platinum_filter","type":"filter","hook":"forward","prio":-20}},
 {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","expr":[{"match":{"op":"==","left":{"concat":[{"payload":{"protocol":"ip","field":"saddr"}},{"payload":{"protocol":"ip","field":"daddr"}}]},"right":"@peer_ips"}},{"counter":"c_peer_routed"},{"accept":null}]}},
 {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","expr":[{"counter":"c_xtenant_routed"},{"drop":null}]}}
]}`

// The same tables as a host installed BEFORE peering has them: tap sets, the
// chains, the drop — and no peer set, no peer accept. dev looked like this on
// 2026-09-04 while every check passed and every `add element … peer_pairs`
// failed with "No such file or directory".
const prePeeringBridgeJSON = `{"nftables":[
 {"table":{"family":"bridge","name":"pt_l2_v1"}},
 {"set":{"family":"bridge","name":"tap_ip","table":"pt_l2_v1","type":["ifname","ipv4_addr"],"elem":[{"concat":["pt-tap-1","10.42.0.5"]}]}},
 {"set":{"family":"bridge","name":"tap_mac","table":"pt_l2_v1","type":["ifname","ether_addr"],"elem":[]}},
 {"chain":{"family":"bridge","name":"antispoof","table":"pt_l2_v1","type":"filter","hook":"prerouting","prio":-300}},
 {"chain":{"family":"bridge","name":"xtenant","table":"pt_l2_v1","type":"filter","hook":"forward","prio":-200}},
 {"rule":{"family":"bridge","table":"pt_l2_v1","chain":"xtenant","expr":[{"counter":"c_xtenant"},{"drop":null}]}}
]}`

const prePeeringFilterJSON = `{"nftables":[
 {"table":{"family":"inet","name":"platinum_filter"}},
 {"chain":{"family":"inet","name":"pt_xtenant","table":"platinum_filter","type":"filter","hook":"forward","prio":-20}},
 {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","expr":[{"counter":"c_xtenant_routed"},{"drop":null}]}}
]}`

// A host whose ruleset predates peering must get BOTH install scripts
// re-applied — by script (which flushes the chain and re-adds accept-then-drop),
// never by deleting the table, which would throw away every tap_ip/tap_mac
// element and disarm anti-spoof for nothing. The readback after each apply is
// the current healthy shape, and the whole thing must then verify.
func TestEnsureL2IsolationReappliesOnPrePeeringRuleset(t *testing.T) {
	r := newRecorder()
	r.install(t)
	r.tables["bridge pt_l2_v1"] = prePeeringBridgeJSON
	r.tables["inet platinum_filter"] = prePeeringFilterJSON
	runNftScript = func(script string) ([]byte, error) {
		r.scripts = append(r.scripts, script)
		// nft applied the script: the readback now shows the current shape.
		if strings.Contains(script, "add table bridge pt_l2_v1") {
			r.tables["bridge pt_l2_v1"] = bridgeTableJSON
		}
		if strings.Contains(script, "add table inet platinum_filter") {
			r.tables["inet platinum_filter"] = filterTableJSON
		}
		return nil, nil
	}
	if err := ensureL2Isolation(); err != nil {
		t.Fatalf("pre-peering host must converge in one pass, got %v (scripts=%d cmds=%v)", err, len(r.scripts), r.cmds)
	}
	all := r.allScripts()
	for _, want := range []string{
		"add set bridge pt_l2_v1 peer_pairs { type ifname . ifname ; }",
		"flush chain bridge pt_l2_v1 xtenant",
		"add set inet platinum_filter peer_ips { type ipv4_addr . ipv4_addr ; }",
		"flush chain inet platinum_filter pt_xtenant",
	} {
		if !strings.Contains(all, want) {
			t.Fatalf("re-apply must include %q, scripts:\n%s", want, all)
		}
	}
	joined := strings.Join(r.cmds, "|")
	if strings.Contains(joined, "delete table bridge pt_l2_v1") || strings.Contains(joined, "delete chain inet platinum_filter pt_xtenant") {
		t.Fatalf("a missing peer set is not schema drift; nothing may be deleted, cmds=%v", r.cmds)
	}
	if len(r.scripts) != 2 {
		t.Fatalf("want exactly one L2 and one L3 apply, got %d", len(r.scripts))
	}
}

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

// A prod host as it is before the IPv6 gate ships: one L3 re-apply (flush and
// re-add in one transaction), nothing deleted, the bridge layer untouched.
func TestEnsureL2IsolationAddsIP6GateInPlace(t *testing.T) {
	r := newRecorder()
	r.install(t)
	r.tables["bridge pt_l2_v1"] = bridgeTableJSON
	r.tables["inet platinum_filter"] = preIP6FilterJSON
	runNftScript = func(script string) ([]byte, error) {
		r.scripts = append(r.scripts, script)
		if strings.Contains(script, "add table inet platinum_filter") {
			r.tables["inet platinum_filter"] = filterTableJSON
		}
		return nil, nil
	}
	if err := ensureL2Isolation(); err != nil {
		t.Fatalf("a pre-IPv6-gate host must converge in one pass, got %v", err)
	}
	if len(r.scripts) != 1 || !strings.Contains(r.scripts[0], `meta nfproto ipv6 iifname "pt-br0" counter name c_ip6_fwd drop`) {
		t.Fatalf("want exactly one L3 apply carrying the IPv6 drops, got %v", r.scripts)
	}
	if len(r.cmds) != 0 {
		t.Fatalf("adding the gate must not delete or touch anything else, cmds=%v", r.cmds)
	}
}

// The bridge must never learn routes from a guest: accept_ra goes to 0 once,
// and a host without the bridge yet is left alone.
func TestEnsureL2IsolationIgnoresGuestRouterAdverts(t *testing.T) {
	r := newRecorder()
	r.install(t)
	r.tables["bridge pt_l2_v1"] = bridgeTableJSON
	r.tables["inet platinum_filter"] = filterTableJSON
	if err := ensureL2Isolation(); err != nil {
		t.Fatalf("no bridge yet must not fail the gate: %v", err)
	}
	if _, err := os.Stat(bridgeAcceptRA); !os.IsNotExist(err) {
		t.Fatalf("must not create the sysctl when the bridge does not exist (err=%v)", err)
	}
	if err := os.WriteFile(bridgeAcceptRA, []byte("1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := ensureL2Isolation(); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(bridgeAcceptRA); strings.TrimSpace(string(b)) != "0" {
		t.Fatalf("accept_ra = %q, want 0", b)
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
// account for. Anti-spoof must not blackhole it, and must not disarm the bound
// TAPs either: only the uncovered port is exempt.
func TestEnsureAntispoofExemptsOnlyTheUncoveredPort(t *testing.T) {
	t.Setenv("PT_L2_ISOLATION", "enforce")
	r := newRecorder()
	r.install(t)
	armedJSON := strings.Replace(bridgeTableJSON,
		`{"rule":{"family":"bridge","table":"pt_l2_v1","chain":"xtenant"`,
		armedAntispoofRules(l2Mode())+`{"rule":{"family":"bridge","table":"pt_l2_v1","chain":"xtenant"`, 1)
	r.tables["bridge pt_l2_v1"] = armedJSON
	setBrif(t, "pt-tap-1", "pt-clo-99")
	setVMs(t, &vmEntry{tapName: "pt-tap-1", ip: "10.42.0.5", mac: "02:42:00:00:00:05"})

	ensureAntispoof()
	scripts := r.allScripts()
	if strings.Count(scripts, "add rule bridge pt_l2_v1 antispoof") != len(l2iso.AntispoofRules(l2Mode())) {
		t.Fatalf("the bound TAPs must keep anti-spoof, got %q", scripts)
	}
	if !strings.Contains(scripts, `add element bridge pt_l2_v1 antispoof_exempt { "pt-clo-99" }`) {
		t.Fatalf("the uncovered port must be the only exempt one: %q", scripts)
	}
	if !antispoofCovers("pt-tap-1") {
		t.Fatal("a bound TAP must stay covered while another port is exempt")
	}
	if antispoofCovers("pt-clo-99") {
		t.Fatal("the exempt port is not covered")
	}
	if antispoofEnforcing() {
		t.Fatal("org secrets need every port covered: an exempt guest can forge a neighbour")
	}
}

// A failed element apply leaves no trustworthy plan, so the chain is emptied as
// before and no TAP counts as covered.
func TestEnsureAntispoofDisarmsWhenTheSetApplyFails(t *testing.T) {
	r := newRecorder()
	r.install(t)
	r.tables["bridge pt_l2_v1"] = bridgeTableJSON
	setBrif(t, "pt-tap-1")
	setVMs(t, &vmEntry{tapName: "pt-tap-1", ip: "10.42.0.5", mac: "02:42:00:00:00:05"})
	r.nextErr[`add element bridge pt_l2_v1 tap_ip { "pt-tap-1" . 10.42.0.5 }`] = fmt.Errorf("exit status 1")

	ensureAntispoof()
	scripts := r.allScripts()
	if strings.Contains(scripts, "add rule bridge pt_l2_v1 antispoof") {
		t.Fatalf("no anti-spoof rule may be installed after a failed set apply: %q", scripts)
	}
	if antispoofCovers("pt-tap-1") {
		t.Fatal("no TAP is covered while disarmed")
	}
}

func TestEnsureAntispoofArmsWhenCovered(t *testing.T) {
	r := newRecorder()
	r.install(t)
	// After the apply the readback must show the armed chain.
	armedJSON := strings.Replace(bridgeTableJSON,
		`{"rule":{"family":"bridge","table":"pt_l2_v1","chain":"xtenant"`,
		armedAntispoofRules(l2Mode())+`{"rule":{"family":"bridge","table":"pt_l2_v1","chain":"xtenant"`, 1)
	r.tables["bridge pt_l2_v1"] = armedJSON
	setBrif(t, "pt-tap-1")
	setVMs(t, &vmEntry{tapName: "pt-tap-1", ip: "10.42.0.5", mac: "02:42:00:00:00:05"})

	ensureAntispoof()
	scripts := r.allScripts()
	if strings.Count(scripts, "add rule bridge pt_l2_v1 antispoof") != len(l2iso.AntispoofRules(l2Mode())) {
		t.Fatalf("expected the anti-spoof rules, got %q", scripts)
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

// armedAntispoofRules is the anti-spoof chain as `nft -j` echoes it once
// AntispoofScript(mode) is applied, each rule followed by a comma: the tagged
// EtherType allowlist first, then the address rules. l2iso.VerifyAntispoof
// reads only the comment and the verdict.
func armedAntispoofRules(mode l2iso.Mode) string {
	first := fmt.Sprintf(`{"rule":{"family":"bridge","table":"pt_l2_v1","chain":"antispoof","comment":%q,"expr":[{"drop":null}]}},`,
		l2iso.EtherTypeTag(mode))
	return first + strings.Repeat(`{"rule":{"family":"bridge","table":"pt_l2_v1","chain":"antispoof","expr":[{"drop":null}]}},`,
		len(l2iso.AntispoofRules(mode))-1)
}

// A host an older agent armed holds anti-spoof without the EtherType
// allowlist, so VLAN-tagged frames pass it. A rule count is no proof the
// chain is current: the chain is re-applied, and while the read-back still
// lacks the allowlist anti-spoof is not reported armed (secret leases need
// it, secretlease.go).
func TestEnsureAntispoofRearmsAChainWithoutTheEtherTypeAllowlist(t *testing.T) {
	t.Setenv("PT_L2_ISOLATION", "enforce")
	r := newRecorder()
	r.install(t)
	stale := strings.Repeat(`{"rule":{"family":"bridge","table":"pt_l2_v1","chain":"antispoof","expr":[{"drop":null}]}},`,
		len(l2iso.AntispoofRules(l2iso.ModeEnforce)))
	r.tables["bridge pt_l2_v1"] = strings.Replace(bridgeTableJSON,
		`{"rule":{"family":"bridge","table":"pt_l2_v1","chain":"xtenant"`,
		stale+`{"rule":{"family":"bridge","table":"pt_l2_v1","chain":"xtenant"`, 1)
	setBrif(t, "pt-tap-1")
	setVMs(t, &vmEntry{tapName: "pt-tap-1", ip: "10.42.0.5", mac: "02:42:00:00:00:05"})
	l2Mu.Lock()
	antispoofInstalled = true
	l2Mu.Unlock()

	ensureAntispoof()

	if !strings.Contains(r.allScripts(), `add rule bridge pt_l2_v1 antispoof iifname "pt-*" ether type != { ip, arp, ip6 }`) {
		t.Fatalf("a chain without the EtherType allowlist must be re-applied, scripts: %q", r.allScripts())
	}
	l2Mu.Lock()
	armed := antispoofInstalled
	l2Mu.Unlock()
	if armed {
		t.Fatal("a read-back without the EtherType allowlist must not report anti-spoof armed")
	}
}

func TestEnsureAntispoofArmsOnIdleHostWithoutBridge(t *testing.T) {
	r := newRecorder()
	r.install(t)
	armedJSON := strings.Replace(bridgeTableJSON,
		`{"rule":{"family":"bridge","table":"pt_l2_v1","chain":"xtenant"`,
		armedAntispoofRules(l2Mode())+`{"rule":{"family":"bridge","table":"pt_l2_v1","chain":"xtenant"`, 1)
	r.tables["bridge pt_l2_v1"] = armedJSON
	brifDir = filepath.Join(t.TempDir(), "missing-brif")
	setVMs(t)

	ensureAntispoof()

	if strings.Count(r.allScripts(), "add rule bridge pt_l2_v1 antispoof") != len(l2iso.AntispoofRules(l2Mode())) {
		t.Fatalf("idle host must install the anti-spoof rules, got %q", r.allScripts())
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
		armedAntispoofRules(l2Mode())+`{"rule":{"family":"bridge","table":"pt_l2_v1","chain":"xtenant"`, 1)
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
	if !strings.Contains(l2iso.L3Ruleset(l2iso.IP6Egress{}), "counter name c_xtenant_routed drop") {
		t.Fatal("the routed cross-tenant drop must not depend on the mode")
	}
}

func TestReleaseRemovesEveryElementForThatTap(t *testing.T) {
	r := newRecorder()
	r.install(t)
	r.tables["bridge pt_l2_v1"] = `{"nftables":[
	 {"set":{"family":"bridge","name":"tap_ip","table":"pt_l2_v1","type":["ifname","ipv4_addr"],
	   "elem":[{"concat":["pt-tap-1","10.42.0.5"]},{"concat":["pt-tap-1","10.42.0.9"]},{"concat":["pt-tap-2","10.42.0.6"]}]}},
	 {"set":{"family":"bridge","name":"tap_mac","table":"pt_l2_v1","type":["ifname","ether_addr"],
	   "elem":[{"concat":["pt-tap-1","02:42:00:00:00:05"]}]}}
	]}`
	releaseTapBindings("pt-tap-1")
	joined := r.everything()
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
	body := func(decl string) string {
		fn := src[strings.Index(src, decl):]
		return fn[:strings.Index(fn, "\n}\n")]
	}
	setup, join, prep := body("func setupTAP("), body("func joinTapBridge("), body("func prepareTapNetwork(")
	bind, joined := strings.Index(setup, "stageTapBindings("), strings.Index(setup, "joinTapBridge(")
	// joinTapBridge's two steps live in tapJoinUp (net_nospawn.go): the `ip -batch`
	// lines, or with PT_NET_NOSPAWN=1 the same two as rtnetlink requests.
	nsrc := srcOf(t, "net_nospawn.go")
	tj := nsrc[strings.Index(nsrc, "func tapJoinUp("):]
	tj = tj[:strings.Index(tj, "\n}\n")]
	master := strings.Index(tj, `"link set dev %s master %s"`)
	up := strings.Index(tj, `"link set dev %s up"`)
	nmaster, nup := strings.Index(tj, "bridgeJoinNative("), strings.Index(tj, "linkUpNative(")
	if bind < 0 || joined < 0 || !strings.Contains(join, "tapJoinUp(") || master < 0 || up < 0 || nmaster < 0 || nup < 0 {
		t.Fatalf("setupTAP shape changed (bind=%d join=%d master=%d up=%d native master=%d up=%d)", bind, joined, master, up, nmaster, nup)
	}
	if bind > joined {
		t.Fatal("setupTAP must register the TAP's addresses BEFORE it joins the bridge")
	}
	if master > up || nmaster > nup {
		t.Fatal("joinTapBridge must keep the master-before-up order, both ways (EBUSY history on the burst spawn path)")
	}
	// The concurrent path keeps the same order (proven by timing in
	// TestPrepareTapNetworkResumeKeepsEveryOrderingAndOverlapsTheRest).
	if s, j := strings.Index(prep, "tapNet.stageBindings("), strings.Index(prep, "tapNet.joinBridge("); s < 0 || j < 0 || s > j {
		t.Fatal("prepareTapNetwork must stage the TAP's bindings before it joins the bridge")
	}
	// Both orders of the teardown (netlocks_create_first.go) drop the registry
	// entry and the nft bindings.
	if td := body("func teardownTAPOrdered("); !strings.Contains(td, "releaseTapBindingsBehindStarts(tapName)") ||
		!strings.Contains(td, "releaseTapBindings(tapName)") {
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
	tail := src[i : i+900]
	// A one-trip guest (restore_one_trip.go) has left the baked pair before the
	// attach, so only it skips that binding.
	if !strings.Contains(tail, "l2iso.MACToIP(img.bakedMac); ok && img.bindBaked && !moved {") || !strings.Contains(tail, "attachTAPBridge(tapName, binds...)") {
		t.Fatalf("clone attach must also bind the snapshot's baked address when the image has no live owner (bindBaked) and the guest has not moved yet:\n%s", tail)
	}
	if !strings.Contains(src, "l2iso.MACToIP(oldMac)") {
		t.Fatal("the fork path must bind the parent snapshot's baked address too")
	}
}

// ---------------------------------------------------------------------------
// Peer allowlist glue (infra/celld/PEERING.md)
// ---------------------------------------------------------------------------
//
// DesiredPeerElems / ReconcilePeers are unit tested in internal/l2iso. What is
// tested here is the part that only exists in this package: resolving the CP's
// sandbox IDs against the agent's OWN vms map, and withdrawing a TAP's peer
// elements at teardown while its address is still knowable.

// setVMsByID keys the map on real sandbox IDs, which is what peer groups name.
func setVMsByID(t *testing.T, entries map[string]*vmEntry) {
	t.Helper()
	vmsMu.Lock()
	old := vms
	vms = map[string]*vmEntry{}
	for id, e := range entries {
		vms[id] = e
	}
	vmsMu.Unlock()
	t.Cleanup(func() {
		vmsMu.Lock()
		vms = old
		vmsMu.Unlock()
	})
}

func setPeerGroupsForTest(t *testing.T, groups []peerGroupWire) {
	t.Helper()
	l2Mu.Lock()
	peerGroups = groups
	l2Mu.Unlock()
	t.Cleanup(func() {
		l2Mu.Lock()
		peerGroups = nil
		l2Mu.Unlock()
	})
}

// peerTables builds bridge/filter JSON carrying the given peer elements.
func peerTables(r *nftRecorder, pairs, ips [][2]string, tapIPs [][2]string) {
	elems := func(v [][2]string) string {
		parts := make([]string, 0, len(v))
		for _, p := range v {
			parts = append(parts, fmt.Sprintf(`{"concat":[%q,%q]}`, p[0], p[1]))
		}
		return strings.Join(parts, ",")
	}
	r.tables["bridge pt_l2_v1"] = `{"nftables":[
 {"table":{"family":"bridge","name":"pt_l2_v1"}},
 {"set":{"family":"bridge","name":"tap_ip","table":"pt_l2_v1","type":["ifname","ipv4_addr"],"elem":[` + elems(tapIPs) + `]}},
 {"set":{"family":"bridge","name":"tap_mac","table":"pt_l2_v1","type":["ifname","ether_addr"],"elem":[]}},
 {"set":{"family":"bridge","name":"peer_pairs","table":"pt_l2_v1","type":["ifname","ifname"],"elem":[` + elems(pairs) + `]}},
 {"chain":{"family":"bridge","name":"antispoof","table":"pt_l2_v1","type":"filter","hook":"prerouting","prio":-300}},
 {"chain":{"family":"bridge","name":"xtenant","table":"pt_l2_v1","type":"filter","hook":"forward","prio":-200}},
 {"rule":{"family":"bridge","table":"pt_l2_v1","chain":"xtenant","expr":[{"counter":"c_xtenant"},{"drop":null}]}}
]}`
	r.tables["inet platinum_filter"] = `{"nftables":[
 {"table":{"family":"inet","name":"platinum_filter"}},
 {"set":{"family":"inet","name":"peer_ips","table":"platinum_filter","type":["ipv4_addr","ipv4_addr"],"elem":[` + elems(ips) + `]}},
 {"chain":{"family":"inet","name":"pt_xtenant","table":"platinum_filter","type":"filter","hook":"forward","prio":-20}},
 {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","expr":[{"counter":"c_xtenant_routed"},{"drop":null}]}}
]}`
}

// The CP names sandboxes; the agent must translate them through its own vms
// map. Nothing else may decide which interface a pair points at.
func TestReconcilePeersResolvesSandboxIDsThroughTheAgentsOwnVMs(t *testing.T) {
	r := newRecorder()
	r.install(t)
	peerTables(r, nil, nil, nil)
	setVMsByID(t, map[string]*vmEntry{
		"sbx_A": {tapName: "pt-tap-11", ip: "10.42.0.11", mac: "02:42:00:00:00:0b"},
		"sbx_B": {tapName: "pt-tap-12", ip: "10.42.0.12", mac: "02:42:00:00:00:0c"},
	})
	setPeerGroupsForTest(t, []peerGroupWire{{ID: "org_1", Sandboxes: []string{"sbx_A", "sbx_B"}}})

	reconcilePeerSets()
	got := strings.Join(r.cmds, "|")
	for _, want := range []string{
		`add element bridge pt_l2_v1 peer_pairs { "pt-tap-11" . "pt-tap-12" }`,
		`add element bridge pt_l2_v1 peer_pairs { "pt-tap-12" . "pt-tap-11" }`,
		`add element inet platinum_filter peer_ips { 10.42.0.11 . 10.42.0.12 }`,
		`add element inet platinum_filter peer_ips { 10.42.0.12 . 10.42.0.11 }`,
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("missing %q in %v", want, r.cmds)
		}
	}
}

// A sandbox the CP names but this host does not run cannot contribute an
// element — there is no interface to name. With only one resolvable member the
// group authorises nothing at all, rather than half a pair.
func TestReconcilePeersSkipsMembersThisHostDoesNotRun(t *testing.T) {
	r := newRecorder()
	r.install(t)
	peerTables(r, nil, nil, nil)
	setVMsByID(t, map[string]*vmEntry{
		"sbx_A": {tapName: "pt-tap-11", ip: "10.42.0.11"},
	})
	setPeerGroupsForTest(t, []peerGroupWire{{ID: "org_1", Sandboxes: []string{"sbx_A", "sbx_ELSEWHERE"}}})

	reconcilePeerSets()
	for _, c := range r.cmds {
		if strings.Contains(c, "peer_pairs") || strings.Contains(c, "peer_ips") {
			t.Fatalf("a single resolvable member must authorise nothing, got %q", c)
		}
	}
}

// Two orgs, one host. The resolver must never emit a pair that crosses them —
// this is the cross-tenant drop the whole package exists to keep.
func TestReconcilePeersNeverPairsAcrossGroups(t *testing.T) {
	r := newRecorder()
	r.install(t)
	peerTables(r, nil, nil, nil)
	setVMsByID(t, map[string]*vmEntry{
		"sbx_A": {tapName: "pt-tap-11", ip: "10.42.0.11"},
		"sbx_B": {tapName: "pt-tap-12", ip: "10.42.0.12"},
		"sbx_X": {tapName: "pt-tap-90", ip: "10.42.0.90"},
		"sbx_Y": {tapName: "pt-tap-91", ip: "10.42.0.91"},
	})
	setPeerGroupsForTest(t, []peerGroupWire{
		{ID: "org_1", Sandboxes: []string{"sbx_A", "sbx_B"}},
		{ID: "org_2", Sandboxes: []string{"sbx_X", "sbx_Y"}},
	})

	reconcilePeerSets()
	for _, c := range r.cmds {
		if !strings.Contains(c, "peer_") {
			continue
		}
		// Any element mentioning one org's interface and the other's is a hole.
		org1 := strings.Contains(c, "pt-tap-11") || strings.Contains(c, "pt-tap-12") ||
			strings.Contains(c, "10.42.0.11") || strings.Contains(c, "10.42.0.12")
		org2 := strings.Contains(c, "pt-tap-90") || strings.Contains(c, "pt-tap-91") ||
			strings.Contains(c, "10.42.0.90") || strings.Contains(c, "10.42.0.91")
		if org1 && org2 {
			t.Fatalf("element crosses org boundary: %q", c)
		}
	}
}

// Silence from the CP means "authorise nothing", and that has to WITHDRAW, not
// merely refrain from adding. This is the whole fail-closed property.
func TestReconcilePeersWithdrawsEverythingWhenTheCPSendsNoGroups(t *testing.T) {
	r := newRecorder()
	r.install(t)
	peerTables(r,
		[][2]string{{"pt-tap-11", "pt-tap-12"}, {"pt-tap-12", "pt-tap-11"}},
		[][2]string{{"10.42.0.11", "10.42.0.12"}},
		nil)
	setVMsByID(t, map[string]*vmEntry{})
	setPeerGroupsForTest(t, nil)

	reconcilePeerSets()
	got := strings.Join(r.cmds, "|")
	for _, want := range []string{
		`delete element bridge pt_l2_v1 peer_pairs { "pt-tap-11" . "pt-tap-12" }`,
		`delete element bridge pt_l2_v1 peer_pairs { "pt-tap-12" . "pt-tap-11" }`,
		`delete element inet platinum_filter peer_ips { 10.42.0.11 . 10.42.0.12 }`,
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("missing withdrawal %q in %v", want, r.cmds)
		}
	}
}

// The steady state runs every 60s on every host forever, and re-adding an
// element that is already there would be a transaction for nothing.
func TestReconcilePeersSteadyStateIssuesNoTransaction(t *testing.T) {
	r := newRecorder()
	r.install(t)
	peerTables(r,
		[][2]string{{"pt-tap-11", "pt-tap-12"}, {"pt-tap-12", "pt-tap-11"}},
		[][2]string{{"10.42.0.11", "10.42.0.12"}, {"10.42.0.12", "10.42.0.11"}},
		nil)
	setVMsByID(t, map[string]*vmEntry{
		"sbx_A": {tapName: "pt-tap-11", ip: "10.42.0.11"},
		"sbx_B": {tapName: "pt-tap-12", ip: "10.42.0.12"},
	})
	setPeerGroupsForTest(t, []peerGroupWire{{ID: "org_1", Sandboxes: []string{"sbx_A", "sbx_B"}}})

	reconcilePeerSets()
	if len(r.cmds) != 0 {
		t.Fatalf("a converged peer set must issue no nft transaction, got %v", r.cmds)
	}
}

// setPeerGroups gates the heartbeat's reconcile. An identical answer must be a
// no-op: a peering that churns is worse than one that never forms, because
// celld reconfigures its ensemble whenever a peer disappears.
func TestSetPeerGroupsOnlyReportsRealChanges(t *testing.T) {
	setPeerGroupsForTest(t, nil)
	g := []peerGroupWire{{ID: "org_1", Sandboxes: []string{"sbx_A", "sbx_B"}}}
	if !setPeerGroups(g) {
		t.Fatal("first delivery is a change")
	}
	if setPeerGroups([]peerGroupWire{{ID: "org_1", Sandboxes: []string{"sbx_A", "sbx_B"}}}) {
		t.Fatal("an identical answer must not trigger a reconcile")
	}
	if !setPeerGroups([]peerGroupWire{{ID: "org_1", Sandboxes: []string{"sbx_A", "sbx_C"}}}) {
		t.Fatal("a changed member is a change")
	}
	if !setPeerGroups(nil) {
		t.Fatal("withdrawal is a change")
	}
}

// TAP names and guest IPs are RECYCLED (pt-tap-<cid>, pt-fork-<octet>). A peer
// element that outlives its sandbox is therefore not stale, it is inherited —
// by a guest that can belong to any org. Teardown must revoke immediately, and
// it must do so while the tap_ip binding can still name the address, because
// the routed peer set is keyed by address and nothing else can resolve it once
// that binding is gone.
func TestReleaseTapBindingsRevokesPeersOnBothLayers(t *testing.T) {
	r := newRecorder()
	r.install(t)
	peerTables(r,
		[][2]string{{"pt-tap-11", "pt-tap-12"}, {"pt-tap-12", "pt-tap-11"}, {"pt-tap-90", "pt-tap-91"}},
		[][2]string{{"10.42.0.11", "10.42.0.12"}, {"10.42.0.12", "10.42.0.11"}, {"10.42.0.90", "10.42.0.91"}},
		[][2]string{{"pt-tap-11", "10.42.0.11"}, {"pt-tap-12", "10.42.0.12"}})

	releaseTapBindings("pt-tap-11")
	got := r.everything()
	for _, want := range []string{
		`delete element bridge pt_l2_v1 peer_pairs { "pt-tap-11" . "pt-tap-12" }`,
		`delete element bridge pt_l2_v1 peer_pairs { "pt-tap-12" . "pt-tap-11" }`,
		`delete element inet platinum_filter peer_ips { 10.42.0.11 . 10.42.0.12 }`,
		`delete element inet platinum_filter peer_ips { 10.42.0.12 . 10.42.0.11 }`,
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("teardown left a hole open: missing %q in %v", want, r.cmds)
		}
	}
	// Somebody else's pair is not ours to withdraw.
	if strings.Contains(got, "pt-tap-90") || strings.Contains(got, "10.42.0.90") {
		t.Fatalf("teardown withdrew an unrelated pair: %v", r.cmds)
	}
	// And the address-keyed withdrawal must precede the binding's removal.
	peerIdx := strings.Index(got, "peer_ips")
	bindIdx := strings.Index(got, `delete element bridge pt_l2_v1 tap_ip`)
	if peerIdx < 0 || bindIdx < 0 || peerIdx > bindIdx {
		t.Fatalf("peer_ips withdrawal must run BEFORE tap_ip is dropped (peer=%d bind=%d): %v", peerIdx, bindIdx, r.cmds)
	}
}

// A teardown removes everything in one nft transaction (one process, one
// commit), peers first, and deletes nothing one element at a time.
func TestReleaseTapBindingsIsOneTransaction(t *testing.T) {
	r := newRecorder()
	r.install(t)
	peerTables(r,
		[][2]string{{"pt-tap-11", "pt-tap-12"}, {"pt-tap-12", "pt-tap-11"}},
		[][2]string{{"10.42.0.11", "10.42.0.12"}, {"10.42.0.12", "10.42.0.11"}},
		[][2]string{{"pt-tap-11", "10.42.0.11"}, {"pt-tap-12", "10.42.0.12"}})

	releaseTapBindings("pt-tap-11")
	if len(r.scripts) != 1 {
		t.Fatalf("%d nft transactions, want 1: %q", len(r.scripts), r.scripts)
	}
	for _, c := range r.cmds {
		if strings.HasPrefix(c, "delete") {
			t.Fatalf("an element went on its own: %v", r.cmds)
		}
	}
	s := r.scripts[0]
	pairs, ips, bind := strings.Index(s, "peer_pairs"), strings.Index(s, "peer_ips"), strings.Index(s, "tap_ip {")
	if pairs < 0 || ips < 0 || bind < 0 || pairs > bind || ips > bind {
		t.Fatalf("peers must go before the binding (pairs=%d ips=%d bind=%d):\n%s", pairs, ips, bind, s)
	}
	if strings.Contains(s, "pt-tap-12\" . 10.42.0.12") {
		t.Fatalf("another TAP's binding was removed:\n%s", s)
	}
}

// Source fences. The peer reconcile has to be on the periodic tick, and it must
// NOT be folded into ensureAntispoof: that function returns early whenever
// bridge coverage is incomplete, and a disarmed anti-spoof chain must not also
// freeze the peer sets in whatever state they happen to be in.
func TestPeerReconcileIsOnTheTickAndNotInsideAntispoof(t *testing.T) {
	main := srcOf(t, "main.go")
	if !strings.Contains(main, "ensureAntispoof()\n\t\t\t// Peer allowlist backstop") {
		t.Fatal("reconcilePeerSets must run on the same 60s tick as ensureAntispoof")
	}
	if !strings.Contains(main, "if setPeerGroups(resp.PeerGroups) {") {
		t.Fatal("the heartbeat must deliver peer groups and reconcile only on a change")
	}
	iso := srcOf(t, "l2iso.go")
	fn := iso[strings.Index(iso, "func ensureAntispoof()"):]
	fn = fn[:strings.Index(fn, "\n}\n")]
	if strings.Contains(fn, "reconcilePeerSets") || strings.Contains(fn, "PeerElements") {
		t.Fatal("ensureAntispoof returns early on incomplete coverage; the peer sets must not be gated on it")
	}
}

// The CP's cap on membership is POLICY; maxPeerElemsPerHost is this agent's own
// RESOURCE ceiling, and the agent does not get to assume the CP applied its own.
//
// The cost is n², and the loop that spends it is the same one that maintains
// anti-spoof for every sandbox on the host. So an implausible group does not
// merely break peering for one org — it stalls source validation for every
// other tenant on the box, cell or not.
func TestPeerBudgetBoundsWhatOneHostWillSpend(t *testing.T) {
	group := func(id string, n int) (peerGroupWire, map[string]*vmEntry) {
		g := peerGroupWire{ID: id}
		vmsFor := map[string]*vmEntry{}
		for i := 0; i < n; i++ {
			sid := fmt.Sprintf("%s_sbx_%04d", id, i)
			g.Sandboxes = append(g.Sandboxes, sid)
			vmsFor[sid] = &vmEntry{
				tapName: fmt.Sprintf("pt-t-%s-%04d", id, i),
				ip:      fmt.Sprintf("10.%d.%d.%d", 42+i/65536, (i/256)%256, i%256),
			}
		}
		return g, vmsFor
	}
	merge := func(ms ...map[string]*vmEntry) map[string]*vmEntry {
		out := map[string]*vmEntry{}
		for _, m := range ms {
			for k, v := range m {
				out[k] = v
			}
		}
		return out
	}
	resolve := func() []l2iso.PeerGroup {
		l2Mu.Lock()
		defer l2Mu.Unlock()
		return resolvePeerGroups()
	}

	t.Run("the CP's own worst case passes untouched", func(t *testing.T) {
		// 32 groups of 8 — exactly PEER_GROUP_MAX_GROUPS x PEER_GROUP_MAX_MEMBERS.
		var groups []peerGroupWire
		all := map[string]*vmEntry{}
		for i := 0; i < 32; i++ {
			g, v := group(fmt.Sprintf("org%02d", i), 8)
			groups = append(groups, g)
			all = merge(all, v)
		}
		setVMsByID(t, all)
		setPeerGroupsForTest(t, groups)

		got := resolve()
		if len(got) != 32 {
			t.Fatalf("the agent's ceiling is BELOW the control plane's cap: only %d of 32 groups survived", len(got))
		}
		pairs, ips := l2iso.DesiredPeerElems(got)
		t.Logf("CP worst case = %d elements against a budget of %d", len(pairs)+len(ips), maxPeerElemsPerHost)
	})

	t.Run("a group past the budget is dropped WHOLE", func(t *testing.T) {
		g, v := group("huge", 128) // 2*128*127 = 32,512 elements
		setVMsByID(t, v)
		setPeerGroupsForTest(t, []peerGroupWire{g})

		got := resolve()
		if len(got) != 0 {
			t.Fatalf("a %d-member group costing %d elements was admitted against a budget of %d (kept %d members)",
				128, peerElemCost(128), maxPeerElemsPerHost, len(got[0].Members))
		}
		// Half a group is an allowlist nobody designed; the drop must be total.
		pairs, ips := l2iso.DesiredPeerElems(got)
		if n := len(pairs) + len(ips); n != 0 {
			t.Fatalf("%d elements survived a group that should have been dropped whole", n)
		}
	})

	t.Run("an affordable group survives an unaffordable one", func(t *testing.T) {
		big, bv := group("huge", 128)
		small, sv := group("small", 4)
		setVMsByID(t, merge(bv, sv))
		setPeerGroupsForTest(t, []peerGroupWire{big, small})

		got := resolve()
		if len(got) != 1 || got[0].ID != "small" {
			t.Fatalf("the affordable group did not survive: %+v", got)
		}
	})

	t.Run("cost counts RESOLVED members, not what the wire claimed", func(t *testing.T) {
		// A group naming 4096 sandboxes that live on OTHER hosts costs this host
		// nothing, and must not be dropped on the strength of its own claim.
		g, _ := group("elsewhere", 4096)
		here, hv := group("here", 4)
		g.Sandboxes = append(g.Sandboxes, here.Sandboxes...)
		setVMsByID(t, hv) // only the 4 local ones resolve
		setPeerGroupsForTest(t, []peerGroupWire{g})

		got := resolve()
		if len(got) != 1 || len(got[0].Members) != 4 {
			t.Fatalf("a group whose members are mostly elsewhere was mis-costed: %+v", got)
		}
	})
}

// A create or resume binds its TAP's three addresses in ONE nft transaction,
// and a batch that fails is retried element by element, so one bad element
// cannot cost the TAP the bindings that would have worked.
func TestStageBindsInOneTransactionAndRetriesEachOnFailure(t *testing.T) {
	r := newRecorder()
	r.install(t)
	stageTapBindings("pt-tap-7", l2iso.Binding{IP: "10.42.3.7", MAC: "02:42:00:00:03:07"})
	if len(r.scripts) != 1 || len(r.cmds) != 0 {
		t.Fatalf("want one batch and no single commands, got scripts=%q cmds=%q", r.scripts, r.cmds)
	}
	for _, want := range []string{
		`add element bridge pt_l2_v1 tap_ip { "pt-tap-7" . 10.42.3.7 }`,
		`add element bridge pt_l2_v1 tap_mac { "pt-tap-7" . 02:42:00:00:03:07 }`,
		`add element bridge pt_l2_v1 tap_ip6 { "pt-tap-7" . fd11:17ec:184c::a2a:307 }`,
	} {
		if !strings.Contains(r.scripts[0], want+"\n") {
			t.Fatalf("batch is missing %q:\n%s", want, r.scripts[0])
		}
	}

	r2 := newRecorder()
	r2.install(t)
	r2.addBatchErr = fmt.Errorf("exit status 1")
	r2.nextErr[`add element bridge pt_l2_v1 tap_mac { "pt-tap-7" . 02:42:00:00:03:07 }`] = fmt.Errorf("exit status 1")
	stageTapBindings("pt-tap-7", l2iso.Binding{IP: "10.42.3.7", MAC: "02:42:00:00:03:07"})
	if len(r2.cmds) != 3 {
		t.Fatalf("a failed batch must retry all three elements on their own, got %q", r2.cmds)
	}
	if !strings.Contains(r2.cmds[0], "tap_ip {") || !strings.Contains(r2.cmds[2], "tap_ip6 {") {
		t.Fatalf("the IPv4 and IPv6 bindings must still be tried around the failing MAC: %q", r2.cmds)
	}
}

// A VM held for recovery adoption is alive on the bridge but not in vms[]. Read
// as an unaccounted port it disarmed anti-spoof for the whole host, and the
// secrets health gate then zeroized every armed credential on it. Its TAP and
// address are known from its own hypervisor, so it is bound like any other.
func TestEnsureAntispoofArmsWithAVMHeldForRecovery(t *testing.T) {
	r := newRecorder()
	r.install(t)
	armedJSON := strings.Replace(bridgeTableJSON,
		`{"rule":{"family":"bridge","table":"pt_l2_v1","chain":"xtenant"`,
		armedAntispoofRules(l2Mode())+`{"rule":{"family":"bridge","table":"pt_l2_v1","chain":"xtenant"`, 1)
	r.tables["bridge pt_l2_v1"] = armedJSON
	setBrif(t, "pt-tap-1", "pt-clo-262")
	setVMs(t, &vmEntry{tapName: "pt-tap-1", ip: "10.42.0.5", mac: "02:42:00:00:00:05"})

	// A restored hypervisor's argv carries no NIC; its restore config does.
	src := t.TempDir()
	if err := os.WriteFile(filepath.Join(src, "config.json"),
		[]byte(`{"net":[{"tap":"pt-clo-262","mac":"02:42:00:00:01:06"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	tap, ip := restoreConfigTapIP([]string{"/usr/local/bin/cloud-hypervisor", "--api-socket", "/x/api.sock",
		"--restore", "source_url=file://" + src + ",resume=true"})
	if tap != "pt-clo-262" || ip != "10.42.1.6" {
		t.Fatalf("restore config NIC: tap=%q ip=%q", tap, ip)
	}
	id := "sbx-held-for-recovery"
	pendingMu.Lock()
	pendingVMs[id] = &pendingVM{tap: tap, ip: ip, mac: guestMAC(262), ipOct: 262}
	pendingMu.Unlock()
	t.Cleanup(func() { dropPending(id) })

	ensureAntispoof()
	l2Mu.Lock()
	armed := antispoofInstalled
	l2Mu.Unlock()
	if !armed {
		t.Fatalf("a held VM's TAP disarmed anti-spoof host-wide: %q", r.allScripts())
	}
	joined := strings.Join(r.cmds, "|")
	if !strings.Contains(joined, `add element bridge pt_l2_v1 tap_ip { "pt-clo-262" . 10.42.1.6 }`) ||
		!strings.Contains(joined, `add element bridge pt_l2_v1 tap_mac { "pt-clo-262" . 02:42:00:00:01:06 }`) {
		t.Fatalf("held VM not bound: %v", r.cmds)
	}
}
