package l2iso

import (
	"flag"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

var updateFixture = flag.Bool("update", false, "rewrite testdata/l2iso.nft")

// Golden fixture. CI feeds testdata/l2iso.nft to `nft --check -f` on a Linux
// runner, which is the only automated proof that nft accepts these rules:
// concatenated set types, `arp saddr ip` in the bridge family and named counter
// references cannot be parsed anywhere else in this repo's test surface.
// Regenerate with `go test ./internal/l2iso/ -run TestDocument -update`.
func TestDocumentMatchesFixture(t *testing.T) {
	// Guest IPv6 ON, so the fixture carries every object the agent can program
	// (the masquerade table only exists then). Off is checked by
	// TestRulesetIsAcceptedByNft and the IP6Rules tests.
	got := Document(ModeEnforce, IP6Egress{Uplink: "eno1"})
	path := filepath.Join("testdata", "l2iso.nft")
	if *updateFixture {
		if err := os.MkdirAll("testdata", 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(got), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if got != string(want) {
		t.Fatalf("testdata/l2iso.nft is stale; regenerate with -update\n--- got ---\n%s\n--- want ---\n%s", got, want)
	}
}

func TestL2RulesetHasCrossTenantDrop(t *testing.T) {
	rs := L2Ruleset()
	want := fmt.Sprintf(`add rule bridge pt_l2_v1 %s iifname "pt-*" oifname "pt-*" counter name c_xtenant drop`, FwdChain)
	if !strings.Contains(rs, want) {
		t.Fatalf("L2Ruleset missing the cross-tenant drop:\n%s", rs)
	}
	if !strings.Contains(rs, fmt.Sprintf("add chain bridge pt_l2_v1 %s { type filter hook forward priority -200 ;", FwdChain)) {
		t.Fatalf("cross-tenant chain is not a forward base chain at -200:\n%s", rs)
	}
	if !strings.Contains(rs, "add chain bridge pt_l2_v1 antispoof { type filter hook prerouting priority -300 ;") {
		t.Fatalf("antispoof chain is not a prerouting base chain at -300:\n%s", rs)
	}
}

// The single most dangerous regression: anything that clears set elements or a
// named counter turns a routine 30s re-apply into a fleet-wide blackhole (every
// running guest loses its binding while anti-spoof is armed) and resets the
// audit measurement. Assert on the literal absence.
func TestL2RulesetNeverFlushesState(t *testing.T) {
	rs := L2Ruleset()
	for _, forbidden := range []string{"flush set", "delete set", "delete table", "delete counter", "flush table", "flush ruleset"} {
		if strings.Contains(rs, forbidden) {
			t.Fatalf("L2Ruleset contains %q, which would clear live state:\n%s", forbidden, rs)
		}
	}
	// The only permitted flush is the fwd chain, and it must be in the same
	// transaction as the re-add of the drop (i.e. the same script).
	if strings.Count(rs, "flush chain") != 1 || !strings.Contains(rs, fmt.Sprintf("flush chain bridge pt_l2_v1 %s", FwdChain)) {
		t.Fatalf("expected exactly one flush, of the cross-tenant chain:\n%s", rs)
	}
	for _, obj := range []string{"add table", "add set", "add counter", "add chain"} {
		if !strings.Contains(rs, obj) {
			t.Fatalf("L2Ruleset should use idempotent %q:\n%s", obj, rs)
		}
	}
}

// Phase A must never arm anti-spoof: the capability check runs before VM
// recovery, so an armed rule against empty sets would take every running guest
// off the network.
func TestL2RulesetCreatesAntispoofChainEmpty(t *testing.T) {
	for _, line := range strings.Split(L2Ruleset(), "\n") {
		if strings.HasPrefix(line, "add rule") && strings.Contains(line, AntispoofChain) {
			t.Fatalf("L2Ruleset installs an anti-spoof rule: %q", line)
		}
	}
}

func TestL3Ruleset(t *testing.T) {
	rs := L3Ruleset(IP6Egress{})
	if !strings.Contains(rs, "add table inet platinum_filter") {
		t.Fatalf("L3Ruleset must create the table idempotently:\n%s", rs)
	}
	for _, forbidden := range []string{"delete table", "flush table", "delete chain inet"} {
		if strings.Contains(rs, forbidden) {
			t.Fatalf("L3Ruleset contains %q; it must never disturb platinum_filter:\n%s", forbidden, rs)
		}
	}
	if !strings.Contains(rs, "add chain inet platinum_filter pt_xtenant { type filter hook forward priority -20 ;") {
		t.Fatalf("pt_xtenant must hook forward at -20 (ahead of the -10 metadata guard):\n%s", rs)
	}
	if !strings.Contains(rs, `add rule inet platinum_filter pt_xtenant iifname "pt-br0" oifname "pt-br0" counter name c_xtenant_routed drop`) {
		t.Fatalf("L3Ruleset missing the routed drop:\n%s", rs)
	}
}

// The host forwards no IPv6 for a guest, either way, and the drops sit after
// the peer accept so the allowlist check still reads it as ahead of every drop.
func TestL3RulesetDropsForwardedIPv6(t *testing.T) {
	rs := L3Ruleset(IP6Egress{})
	peer := strings.Index(rs, "@peer_ips counter name c_peer_routed accept")
	in := strings.Index(rs, `pt_xtenant meta nfproto ipv6 iifname "pt-br0" counter name c_ip6_fwd drop`)
	out := strings.Index(rs, `pt_xtenant meta nfproto ipv6 oifname "pt-br0" counter name c_ip6_fwd drop`)
	xt := strings.Index(rs, "counter name c_xtenant_routed drop")
	if in < 0 || out < 0 {
		t.Fatalf("L3Ruleset must drop forwarded IPv6 in both directions:\n%s", rs)
	}
	if !(peer < in && in < out && out < xt) {
		t.Fatalf("want peer accept < ipv6 in < ipv6 out < routed drop, got %d %d %d %d:\n%s", peer, in, out, xt, rs)
	}
	if !strings.Contains(rs, "add counter inet platinum_filter c_ip6_fwd") {
		t.Fatalf("the IPv6 drops reference a named counter the ruleset must create:\n%s", rs)
	}
}

// A host whose pt_xtenant predates the gate must fail verification, so
// ensureL2Isolation re-applies L3Ruleset (one flush-and-add transaction).
func TestVerifyL3RequiresIP6Gate(t *testing.T) {
	old := goodFilterHead + filterPeerAcceptRule + ",\n" + filterDropRule + "\n]}"
	if err := VerifyL3(mustParse(t, old), IP6Egress{}); err == nil || !strings.Contains(err.Error(), "IPv6") {
		t.Fatalf("a pt_xtenant without the IPv6 drops must not verify, got %v", err)
	}
	inOnly := goodFilterHead + filterPeerAcceptRule + ",\n" + filterIP6RejectRule + ",\n" + filterIP6InRule + ",\n" + filterDropRule + "\n]}"
	if err := VerifyL3(mustParse(t, inOnly), IP6Egress{}); err == nil || !strings.Contains(err.Error(), "oifname") {
		t.Fatalf("a pt_xtenant that only drops one direction must not verify, got %v", err)
	}
	accepting := strings.Replace(goodFilterJSON, `"iifname"}},"right":"pt-br0"}},{"counter":"c_ip6_fwd"},{"drop":null}`,
		`"iifname"}},"right":"pt-br0"}},{"counter":"c_ip6_fwd"},{"accept":null}`, 1)
	if err := VerifyL3(mustParse(t, accepting), IP6Egress{}); err == nil {
		t.Fatal("an IPv6 rule that accepts instead of dropping must not verify")
	}
	otherIf := strings.Replace(goodFilterJSON, `"oifname"}},"right":"pt-br0"`, `"oifname"}},"right":"eno1"`, 1)
	if err := VerifyL3(mustParse(t, otherIf), IP6Egress{}); err == nil {
		t.Fatal("an IPv6 drop on a different interface must not verify")
	}
}

// pt_xtenant must run strictly BEFORE the metadata guard, which sits at -10 in
// the same table and contains a terminal `ct state established,related accept`.
func TestXtenantPriorityBeatsMetadataGuard(t *testing.T) {
	const netguardPriority = -10 // internal/netguard.Priority
	if XtenantPriority >= netguardPriority {
		t.Fatalf("XtenantPriority = %d must be < %d", XtenantPriority, netguardPriority)
	}
}

func TestAntispoofRulesVerdictByMode(t *testing.T) {
	enforce := AntispoofRules(ModeEnforce)
	if len(enforce) != 7 {
		t.Fatalf("expected 7 enforce rules, got %d", len(enforce))
	}
	if enforce[1] != "iifname @"+SetAntispoofExempt+" accept" || AntispoofRules(ModeAudit)[1] != enforce[1] {
		t.Fatalf("rule 2 must be the exempt-port accept in both modes: %q", enforce[1])
	}
	for _, r := range append([]string{enforce[0]}, enforce[2:]...) {
		// The EtherType allowlist's comment follows its verdict.
		if body, _, _ := strings.Cut(r, " comment "); !strings.HasSuffix(body, " drop") {
			t.Fatalf("enforce rule does not drop: %q", r)
		}
	}
	audit := AntispoofRules(ModeAudit)
	if len(audit) != 7 {
		t.Fatalf("expected 7 audit rules, got %d", len(audit))
	}
	for _, r := range append([]string{audit[0]}, audit[2:]...) {
		if strings.Contains(r, "drop") {
			t.Fatalf("audit rule must count only: %q", r)
		}
		if !strings.Contains(r, "counter name") {
			t.Fatalf("audit rule must carry a named counter: %q", r)
		}
	}
	script := AntispoofScript(ModeEnforce)
	if !strings.HasPrefix(script, "flush chain bridge pt_l2_v1 antispoof\n") {
		t.Fatalf("anti-spoof apply must flush first, in the same transaction:\n%s", script)
	}
	if strings.Count(script, "add rule") != 7 {
		t.Fatalf("expected 7 rules in the anti-spoof transaction:\n%s", script)
	}
	if !strings.Contains(script, "flush set bridge pt_l2_v1 antispoof_exempt\n") || strings.Contains(script, "add element bridge pt_l2_v1 antispoof_exempt") {
		t.Fatalf("an arm with no uncovered port must leave the exempt set empty:\n%s", script)
	}
	if got := AntispoofScript(ModeEnforce, "pt-tap-7", "pt-clo-9"); !strings.Contains(got, `add element bridge pt_l2_v1 antispoof_exempt { "pt-tap-7", "pt-clo-9" }`) {
		t.Fatalf("uncovered ports must be the exempt set's only elements:\n%s", got)
	}
}

func TestParseMode(t *testing.T) {
	cases := map[string]struct {
		mode Mode
		ok   bool
	}{
		// unset must land on audit: nothing seeds PT_L2_ISOLATION, so an enforce
		// default armed anti-spoof on every host the moment the binary rolled.
		"":         {ModeAudit, true},
		"enforce":  {ModeEnforce, true},
		" AUDIT ":  {ModeAudit, true},
		"off":      {ModeEnforce, false},
		"disabled": {ModeEnforce, false},
	}
	for in, want := range cases {
		got, ok := ParseMode(in)
		if got != want.mode || ok != want.ok {
			t.Fatalf("ParseMode(%q) = %q,%v want %q,%v", in, got, ok, want.mode, want.ok)
		}
	}
}

func TestMACToIPRoundTrip(t *testing.T) {
	// Mirrors allocIP (network.go): mac = 02:42:00:00:HI:LO for 10.42.HI.LO,
	// with .0 and .255 host octets never handed out.
	for n := (1 << 8) | 1; n <= (255<<8)|254; n += 331 {
		hi, lo := (n>>8)&0xff, n&0xff
		if lo == 0 || lo == 255 {
			continue
		}
		mac := fmt.Sprintf("02:42:00:00:%02x:%02x", hi, lo)
		wantIP := fmt.Sprintf("10.42.%d.%d", hi, lo)
		gotIP, gotNum, ok := MACToIP(mac)
		if !ok || gotIP != wantIP || gotNum != n {
			t.Fatalf("MACToIP(%q) = %q,%d,%v want %q,%d,true", mac, gotIP, gotNum, ok, wantIP, n)
		}
	}
	for _, bad := range []string{"", "02:42:00:00:01", "zz:zz:zz:zz:zz:zz", "02:42:00:00:01:00", "02:42:00:00:01:ff"} {
		if _, _, ok := MACToIP(bad); ok {
			t.Fatalf("MACToIP(%q) should not decode", bad)
		}
	}
}

func TestElementArgs(t *testing.T) {
	add := AddElementArgs(SetTapIP, Elem{Tap: "pt-tap-101", Val: "10.42.0.5"})
	want := []string{"add", "element", "bridge", "pt_l2_v1", "tap_ip", `{ "pt-tap-101" . 10.42.0.5 }`}
	if strings.Join(add, "|") != strings.Join(want, "|") {
		t.Fatalf("AddElementArgs = %v want %v", add, want)
	}
	del := DelElementArgs(SetTapMAC, Elem{Tap: "pt-tap-101", Val: "02:42:00:00:00:05"})
	if del[0] != "delete" || del[4] != "tap_mac" {
		t.Fatalf("DelElementArgs = %v", del)
	}
}

// ---------------------------------------------------------------------------
// readback parsing / verification
// ---------------------------------------------------------------------------

const bridgePeerAcceptRule = ` {"rule":{"family":"bridge","table":"pt_l2_v1","chain":"xtenant","expr":[
   {"match":{"op":"==","left":{"concat":[{"meta":{"key":"iifname"}},{"meta":{"key":"oifname"}}]},"right":"@peer_pairs"}},
   {"counter":"c_peer"},{"accept":null}]}}`

const bridgeDropRule = ` {"rule":{"family":"bridge","table":"pt_l2_v1","chain":"xtenant","expr":[
   {"match":{"op":"==","left":{"meta":{"key":"iifname"}},"right":"pt-*"}},
   {"counter":"c_xtenant"},{"drop":null}]}}`

const goodBridgeHead = `{"nftables":[
 {"metainfo":{"version":"1.0.9"}},
 {"table":{"family":"bridge","name":"pt_l2_v1","handle":1}},
 {"set":{"family":"bridge","name":"tap_ip","table":"pt_l2_v1","type":["ifname","ipv4_addr"],
   "elem":[{"concat":["pt-tap-101","10.42.0.5"]},{"elem":{"val":{"concat":["pt-clo-260","10.42.1.4"]}}}]}},
 {"set":{"family":"bridge","name":"tap_mac","table":"pt_l2_v1","type":["ifname","ether_addr"],
   "elem":[{"concat":["pt-tap-101","02:42:00:00:00:05"]}]}},
 {"set":{"family":"bridge","name":"tap_ip6","table":"pt_l2_v1","type":["ifname","ipv6_addr"],
   "elem":[{"concat":["pt-tap-101","fd11:17ec:184c::a2a:5"]}]}},
 {"set":{"family":"bridge","name":"peer_pairs","table":"pt_l2_v1","type":["ifname","ifname"]}},
 {"chain":{"family":"bridge","name":"antispoof","table":"pt_l2_v1","type":"filter","hook":"prerouting","prio":-300,"policy":"accept"}},
 {"chain":{"family":"bridge","name":"xtenant","table":"pt_l2_v1","type":"filter","hook":"forward","prio":-200,"policy":"accept"}},
`

// The healthy table, rules in install order: peer accept, then the drop.
var goodBridgeJSON = goodBridgeHead + bridgePeerAcceptRule + ",\n" + bridgeDropRule + "\n]}"

func mustParse(t *testing.T, s string) *Doc {
	t.Helper()
	d, err := Parse([]byte(s))
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}
	return d
}

func TestVerifyL2Good(t *testing.T) {
	if err := VerifyL2(mustParse(t, goodBridgeJSON)); err != nil {
		t.Fatalf("VerifyL2 on a healthy table: %v", err)
	}
	if NeedsRebuild(mustParse(t, goodBridgeJSON)) {
		t.Fatal("healthy table should not need a rebuild")
	}
}

// The apply exit code is never trusted: a table that came back without the drop
// must fail verification, which is what makes the fail-closed gate real.
func TestVerifyL2MissingDrop(t *testing.T) {
	noDrop := strings.Replace(goodBridgeJSON, `{"counter":"c_xtenant"},{"drop":null}`, `{"counter":"c_xtenant"}`, 1)
	err := VerifyL2(mustParse(t, noDrop))
	if err == nil || !strings.Contains(err.Error(), "cross-tenant drop") {
		t.Fatalf("expected a missing-drop error, got %v", err)
	}
	if err := VerifyL2(mustParse(t, `{"nftables":[]}`)); err == nil {
		t.Fatal("an empty table must not verify")
	}
}

func TestNeedsRebuildOnSchemaDrift(t *testing.T) {
	wrongType := strings.Replace(goodBridgeJSON, `"type":["ifname","ipv4_addr"]`, `"type":["ifname","ipv6_addr"]`, 1)
	if !NeedsRebuild(mustParse(t, wrongType)) {
		t.Fatal("a set with the wrong key type must force a rebuild (add set would ERROR)")
	}
	wrongPrio := strings.Replace(goodBridgeJSON, `"hook":"forward","prio":-200`, `"hook":"forward","prio":0`, 1)
	if !NeedsRebuild(mustParse(t, wrongPrio)) {
		t.Fatal("a base chain at the wrong priority must force a rebuild")
	}
	regularChain := strings.Replace(goodBridgeJSON,
		`"type":"filter","hook":"forward","prio":-200,"policy":"accept"`, `"handle":9`, 1)
	if !NeedsRebuild(mustParse(t, regularChain)) {
		t.Fatal("a non-base chain squatting on the name must force a rebuild")
	}
}

const filterPeerAcceptRule = ` {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","expr":[
   {"match":{"op":"==","left":{"concat":[{"payload":{"protocol":"ip","field":"saddr"}},{"payload":{"protocol":"ip","field":"daddr"}}]},"right":"@peer_ips"}},
   {"counter":"c_peer_routed"},{"accept":null}]}}`

const filterDropRule = ` {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","expr":[{"counter":"c_xtenant_routed"},{"drop":null}]}}`

const goodFilterHead = `{"nftables":[
 {"table":{"family":"inet","name":"platinum_filter"}},
 {"set":{"family":"inet","name":"peer_ips","table":"platinum_filter","type":["ipv4_addr","ipv4_addr"]}},
 {"chain":{"family":"inet","name":"forward","table":"platinum_filter","type":"filter","hook":"forward","prio":0,"policy":"accept"}},
 {"chain":{"family":"inet","name":"guard","table":"platinum_filter","type":"filter","hook":"forward","prio":-10,"policy":"accept"}},
 {"chain":{"family":"inet","name":"pt_xtenant","table":"platinum_filter","type":"filter","hook":"forward","prio":-20,"policy":"accept"}},
`

// Verbatim `nft -j` output for the guest IPv6 rules with guest IPv6 OFF (nft
// v1.0.9, applied in a scratch netns on a dev host, 2026-10-08), so the
// verifier is tested against what the kernel echoes.
const filterIP6RejectRule = ` {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","handle":12,"comment":"pt-ip6 f8f6f741","expr":[{"match":{"op":"==","left":{"meta":{"key":"iifname"}},"right":"pt-br0"}},{"match":{"op":"==","left":{"payload":{"protocol":"ip6","field":"saddr"}},"right":{"prefix":{"addr":"fd11:17ec:184c::","len":64}}}},{"counter":"c_ip6_fwd"},{"reject":{"type":"icmpv6","expr":"admin-prohibited"}}]}}`

const filterIP6InRule = ` {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","handle":13,"comment":"pt-ip6 f8f6f741","expr":[{"match":{"op":"==","left":{"meta":{"key":"nfproto"}},"right":"ipv6"}},{"match":{"op":"==","left":{"meta":{"key":"iifname"}},"right":"pt-br0"}},{"counter":"c_ip6_fwd"},{"drop":null}]}}`

const filterIP6OutRule = ` {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","handle":14,"comment":"pt-ip6 f8f6f741","expr":[{"match":{"op":"==","left":{"meta":{"key":"nfproto"}},"right":"ipv6"}},{"match":{"op":"==","left":{"meta":{"key":"oifname"}},"right":"pt-br0"}},{"counter":"c_ip6_fwd"},{"drop":null}]}}`

var goodFilterJSON = goodFilterHead + filterPeerAcceptRule + ",\n" + filterIP6RejectRule + ",\n" + filterIP6InRule + ",\n" + filterIP6OutRule + ",\n" + filterDropRule + "\n]}"

func TestVerifyL3(t *testing.T) {
	if err := VerifyL3(mustParse(t, goodFilterJSON), IP6Egress{}); err != nil {
		t.Fatalf("VerifyL3 on a healthy table: %v", err)
	}
	if XtenantChainNeedsRebuild(mustParse(t, goodFilterJSON)) {
		t.Fatal("healthy pt_xtenant should not need a rebuild")
	}
	missing := strings.Replace(goodFilterJSON, `"name":"pt_xtenant"`, `"name":"other"`, 1)
	if err := VerifyL3(mustParse(t, missing), IP6Egress{}); err == nil {
		t.Fatal("a missing pt_xtenant chain must not verify")
	}
	drifted := strings.Replace(goodFilterJSON,
		`"name":"pt_xtenant","table":"platinum_filter","type":"filter","hook":"forward","prio":-20`,
		`"name":"pt_xtenant","table":"platinum_filter","type":"filter","hook":"forward","prio":5`, 1)
	if !XtenantChainNeedsRebuild(mustParse(t, drifted)) {
		t.Fatal("a pt_xtenant at the wrong priority must be recreated")
	}
}

func TestElementsParsesBothShapes(t *testing.T) {
	d := mustParse(t, goodBridgeJSON)
	got := d.Elements(SetTapIP)
	if len(got) != 2 {
		t.Fatalf("expected 2 tap_ip elements, got %v", got)
	}
	if got[0] != (Elem{Tap: "pt-clo-260", Val: "10.42.1.4"}) || got[1] != (Elem{Tap: "pt-tap-101", Val: "10.42.0.5"}) {
		t.Fatalf("unexpected elements: %v", got)
	}
	// Peer accept + cross-tenant drop: the two rules the install script writes.
	if n := d.RuleCount(FwdChain); n != 2 {
		t.Fatalf("RuleCount(%s) = %d want 2", FwdChain, n)
	}
	if n := d.RuleCount(AntispoofChain); n != 0 {
		t.Fatalf("RuleCount(antispoof) = %d want 0", n)
	}
}

// ---------------------------------------------------------------------------
// reconciliation
// ---------------------------------------------------------------------------

func TestReconcileAddsMissing(t *testing.T) {
	p := Reconcile(
		[]Binding{{Tap: "pt-tap-1", IP: "10.42.0.5", MAC: "02:42:00:00:00:05"}},
		nil, nil, []string{"pt-tap-1"},
	)
	if len(p.AddIP) != 1 || p.AddIP[0] != (Elem{Tap: "pt-tap-1", Val: "10.42.0.5"}) {
		t.Fatalf("AddIP = %v", p.AddIP)
	}
	if len(p.AddMAC) != 1 || len(p.DelIP) != 0 || len(p.DelMAC) != 0 {
		t.Fatalf("unexpected plan %+v", p)
	}
	if !p.Covered() {
		t.Fatalf("port covered by the plan must count as covered: %v", p.Uncovered)
	}
}

// The tap-name-reuse spoof hole: TAP names come from a control-plane supplied
// vsock cid and are recreated verbatim on resume, while IPs come from an
// independent recycling allocator. A stale pair must be DELETED, not merely
// left alongside the new one.
func TestReconcileDeletesStaleValueForLiveTap(t *testing.T) {
	p := Reconcile(
		[]Binding{{Tap: "pt-tap-1", IP: "10.42.0.9", MAC: "02:42:00:00:00:09"}},
		[]Elem{{Tap: "pt-tap-1", Val: "10.42.0.5"}},
		[]Elem{{Tap: "pt-tap-1", Val: "02:42:00:00:00:05"}},
		[]string{"pt-tap-1"},
	)
	if len(p.DelIP) != 1 || p.DelIP[0].Val != "10.42.0.5" {
		t.Fatalf("stale ip not deleted: %+v", p)
	}
	if len(p.AddIP) != 1 || p.AddIP[0].Val != "10.42.0.9" {
		t.Fatalf("new ip not added: %+v", p)
	}
	if len(p.DelMAC) != 1 || len(p.AddMAC) != 1 {
		t.Fatalf("mac not reconciled: %+v", p)
	}
}

// A TAP created mid-spawn is on the bridge before it is in the vms map. Never
// strip it: that would blackhole a booting guest.
func TestReconcileKeepsUnknownTapStillOnBridge(t *testing.T) {
	p := Reconcile(nil, []Elem{{Tap: "pt-tap-2", Val: "10.42.0.7"}}, nil, []string{"pt-tap-2"})
	if len(p.DelIP) != 0 {
		t.Fatalf("element for a live bridge port must be kept: %+v", p)
	}
	if !p.Covered() {
		t.Fatalf("a port with an existing element is covered: %v", p.Uncovered)
	}
}

func TestReconcileDeletesTapGoneFromBothTruthAndBridge(t *testing.T) {
	p := Reconcile(nil, []Elem{{Tap: "pt-tap-3", Val: "10.42.0.8"}}, nil, []string{})
	if len(p.DelIP) != 1 || p.DelIP[0].Tap != "pt-tap-3" {
		t.Fatalf("dead element must be reaped: %+v", p)
	}
}

// Coverage false is the guard for the VM recoverRunningVMs silently skipped: it
// is alive, on the bridge, and in no map. Arming anti-spoof would kill it.
func TestReconcileCoverage(t *testing.T) {
	p := Reconcile(
		[]Binding{{Tap: "pt-tap-1", IP: "10.42.0.5", MAC: "02:42:00:00:00:05"}},
		nil, nil,
		[]string{"pt-tap-1", "pt-clo-77"},
	)
	if p.Covered() {
		t.Fatal("pt-clo-77 has no binding; coverage must be false")
	}
	if len(p.Uncovered) != 1 || p.Uncovered[0] != "pt-clo-77" {
		t.Fatalf("Uncovered = %v", p.Uncovered)
	}
	// A non pt-* port (an operator-attached uplink) is out of the rules' scope
	// and must not hold anti-spoof down forever.
	p2 := Reconcile(
		[]Binding{{Tap: "pt-tap-1", IP: "10.42.0.5", MAC: "02:42:00:00:00:05"}},
		nil, nil, []string{"pt-tap-1", "eth9"},
	)
	if !p2.Covered() {
		t.Fatalf("non pt-* port must not count as uncovered: %v", p2.Uncovered)
	}
}

func TestReconcileSteadyStateIsEmpty(t *testing.T) {
	p := Reconcile(
		[]Binding{{Tap: "pt-tap-1", IP: "10.42.0.5", MAC: "02:42:00:00:00:05"}},
		[]Elem{{Tap: "pt-tap-1", Val: "10.42.0.5"}},
		[]Elem{{Tap: "pt-tap-1", Val: "02:42:00:00:00:05"}},
		[]string{"pt-tap-1"},
	)
	if !p.Empty() || !p.Covered() {
		t.Fatalf("steady state must produce no work: %+v", p)
	}
}

// nft echoes ether addresses lower-cased; a case difference must not churn a
// delete/add pair every 60s.
func TestReconcileMACCaseInsensitive(t *testing.T) {
	p := Reconcile(
		[]Binding{{Tap: "pt-tap-1", IP: "10.42.0.5", MAC: "02:42:00:00:00:AB"}},
		[]Elem{{Tap: "pt-tap-1", Val: "10.42.0.5"}},
		[]Elem{{Tap: "pt-tap-1", Val: "02:42:00:00:00:ab"}},
		[]string{"pt-tap-1"},
	)
	if !p.Empty() {
		t.Fatalf("case-only MAC difference must be a no-op: %+v", p)
	}
}

// The golden-fixture test compares generated text against a checked-in string,
// which proves the renderer is stable but says NOTHING about whether nftables
// will accept the result. That gap shipped a real defect: the forward chain was
// named "fwd", a reserved word in the nft parser, so the kernel rejected the
// whole document and cross-tenant isolation silently did not exist while every
// unit test stayed green. Feed the real thing to the real parser.
//
// --check parses and validates without committing anything to the kernel, so
// this is safe to run anywhere. Skips where nft is unavailable (darwin dev
// boxes); the Linux CI job is where it actually gates.
func TestRulesetIsAcceptedByNft(t *testing.T) {
	nft, err := exec.LookPath("nft")
	if err != nil {
		t.Skip("nft not installed; this guard runs on Linux CI")
	}
	for _, c := range []struct {
		mode Mode
		e    IP6Egress
	}{{ModeAudit, IP6Egress{}}, {ModeEnforce, IP6Egress{}}, {ModeAudit, IP6Egress{Uplink: "eno1"}}, {ModeEnforce, IP6Egress{Uplink: "eno1"}}} {
		mode := c.mode
		doc := Document(mode, c.e)
		cmd := exec.Command(nft, "--check", "-f", "-")
		cmd.Stdin = strings.NewReader(doc)
		out, err := cmd.CombinedOutput()
		if err != nil {
			if strings.Contains(string(out), "Operation not permitted") ||
				strings.Contains(string(out), "Permission denied") {
				t.Skip("nft --check needs privileges here; CI runs as root")
			}
			t.Fatalf("nft rejected the generated ruleset for mode %v:\n%s\n--- document ---\n%s",
				mode, out, doc)
		}
	}
}

// ── peer pairs (infra/celld/PEERING.md) ─────────────────────────────────────
// A cell runtime acks a durable write once every follower has the segment on
// disk. Co-locating both followers in ONE microVM makes them share a failure
// domain: measured on dev, killing that VM lost 37.2% of ACKNOWLEDGED writes.
// These lock the properties that let guests peer WITHOUT weakening the default.

func TestPeerAllowPrecedesTheDrop(t *testing.T) {
	// ORDER IS THE MECHANISM. nft evaluates in order under a policy-accept
	// chain: allow-then-drop peers, drop-then-allow silently never peers.
	for _, tc := range []struct{ name, doc, allow, drop string }{
		{"bridge", L2Ruleset(),
			"iifname . oifname @" + SetPeerPairs,
			"iifname \"" + TapPrefix + "\" oifname \"" + TapPrefix + "\""},
		{"routed", L3Ruleset(IP6Egress{}),
			"ip saddr . ip daddr @" + SetPeerIPs,
			"iifname \"" + BridgeIface + "\" oifname \"" + BridgeIface + "\""},
	} {
		a, d := strings.Index(tc.doc, tc.allow), strings.Index(tc.doc, tc.drop)
		if a < 0 {
			t.Fatalf("%s: peer allow rule is gone — cell runners cannot peer", tc.name)
		}
		if d < 0 {
			t.Fatalf("%s: cross-tenant DROP is gone — isolation lost", tc.name)
		}
		if a > d {
			t.Fatalf("%s: allow at %d comes AFTER drop at %d; peering can never match", tc.name, a, d)
		}
	}
}

func TestPeerSetsShipEmpty(t *testing.T) {
	// The allow is only ever as wide as the set, so the set must be DECLARED
	// and never seeded here. An element in the generated document would be a
	// standing cross-tenant hole on every host that applies it.
	doc := L2Ruleset() + L3Ruleset(IP6Egress{})
	for _, s := range []string{SetPeerPairs, SetPeerIPs} {
		if !strings.Contains(doc, "add set") || !strings.Contains(doc, s) {
			t.Fatalf("set %s is not declared", s)
		}
		if strings.Contains(doc, "add element") {
			t.Fatalf("ruleset seeds elements; %s must start empty", s)
		}
	}
	// Empty set == today's behaviour: the unconditional drops are untouched.
	if !strings.Contains(L2Ruleset(), "counter name "+CounterXtenant+" drop") {
		t.Fatal("bridge cross-tenant drop no longer ends in drop")
	}
	if !strings.Contains(L3Ruleset(IP6Egress{}), "counter name "+CounterXtenantRouted+" drop") {
		t.Fatal("routed cross-tenant drop no longer ends in drop")
	}
}

func TestPeerTrafficIsSeparatelyCounted(t *testing.T) {
	// c_peer rising while c_xtenant stays flat is what a healthy peering looks
	// like; a nonzero c_peer on a host with no pairs is a bug. Both must exist.
	doc := L2Ruleset() + L3Ruleset(IP6Egress{})
	for _, c := range []string{CounterPeer, CounterPeerRouted, CounterXtenant, CounterXtenantRouted} {
		if !strings.Contains(doc, "add counter") || !strings.Contains(doc, c) {
			t.Fatalf("counter %s missing — an allowed pair would be unauditable", c)
		}
	}
}

func TestAntispoofStillBindsEveryTap(t *testing.T) {
	// Peering lets two named TAPs talk; it must not let either impersonate a
	// third. Anti-spoof is unchanged and still binds each TAP to its IP and MAC.
	rules := AntispoofRules(ModeEnforce)
	if len(rules) != 7 {
		t.Fatalf("expected 7 anti-spoof rules, got %d", len(rules))
	}
	joined := strings.Join(rules, "\n")
	for _, want := range []string{"ip saddr != @" + SetTapIP, "arp saddr ip != @" + SetTapIP, "ether saddr != @" + SetTapMAC,
		"ip6 saddr != @" + SetTapIP6, "icmpv6 taddr != @" + SetTapIP6} {
		if !strings.Contains(joined, want) {
			t.Fatalf("anti-spoof lost %q", want)
		}
	}
	if strings.Contains(joined, SetPeerPairs) || strings.Contains(joined, SetPeerIPs) {
		t.Fatal("anti-spoof must not consult the peer sets")
	}
}

// ── peer reconciliation ─────────────────────────────────────────────────────

func TestDesiredPeerElemsPairsOnlyWithinAGroup(t *testing.T) {
	groups := []PeerGroup{
		{ID: "orgA", Members: []Binding{{Tap: "pt-a", IP: "10.42.1.1"}, {Tap: "pt-b", IP: "10.42.1.2"}}},
		{ID: "orgB", Members: []Binding{{Tap: "pt-c", IP: "10.42.1.3"}}},
	}
	pairs, ips := DesiredPeerElems(groups)
	// orgA yields both directions; orgB has one member and authorises nothing.
	want := []PeerElem{{"pt-a", "pt-b"}, {"pt-b", "pt-a"}}
	if len(pairs) != len(want) {
		t.Fatalf("pairs = %v, want %v", pairs, want)
	}
	for i := range want {
		if pairs[i] != want[i] {
			t.Fatalf("pairs = %v, want %v", pairs, want)
		}
	}
	for _, e := range pairs {
		if e.A == "pt-c" || e.B == "pt-c" {
			t.Fatalf("orgB member leaked into a pair: %v", e)
		}
		if e.A == e.B {
			t.Fatalf("self-pair emitted: %v", e)
		}
	}
	if len(ips) != 2 || ips[0] != (PeerElem{"10.42.1.1", "10.42.1.2"}) {
		t.Fatalf("ips = %v", ips)
	}
}

func TestDesiredPeerElemsNeverCrossesGroups(t *testing.T) {
	// The property that makes this safe to ship: two orgs on one host, each with
	// a real pair, must produce ZERO cross-org elements.
	groups := []PeerGroup{
		{ID: "orgA", Members: []Binding{{Tap: "pt-a1", IP: "10.42.1.1"}, {Tap: "pt-a2", IP: "10.42.1.2"}}},
		{ID: "orgB", Members: []Binding{{Tap: "pt-b1", IP: "10.42.2.1"}, {Tap: "pt-b2", IP: "10.42.2.2"}}},
	}
	pairs, ips := DesiredPeerElems(groups)
	if len(pairs) != 4 || len(ips) != 4 {
		t.Fatalf("want 4 pairs and 4 ips, got %d/%d", len(pairs), len(ips))
	}
	for _, e := range pairs {
		if strings.HasPrefix(e.A, "pt-a") != strings.HasPrefix(e.B, "pt-a") {
			t.Fatalf("CROSS-TENANT PAIR EMITTED: %v", e)
		}
	}
	for _, e := range ips {
		if strings.HasPrefix(e.A, "10.42.1.") != strings.HasPrefix(e.B, "10.42.1.") {
			t.Fatalf("CROSS-TENANT IP PAIR EMITTED: %v", e)
		}
	}
}

func TestReconcilePeersWithdrawsEverythingWhenCPSendsNothing(t *testing.T) {
	// A stale peer element keeps a hole open after the CP has closed it, so the
	// no-groups case must delete, never "leave it alone".
	actualPairs := []PeerElem{{"pt-a", "pt-b"}, {"pt-b", "pt-a"}}
	actualIPs := []PeerElem{{"10.42.1.1", "10.42.1.2"}}
	p := ReconcilePeers(nil, actualPairs, actualIPs)
	if len(p.DelPairs) != 2 || len(p.DelIPs) != 1 {
		t.Fatalf("expected every element withdrawn, got %+v", p)
	}
	if len(p.AddPairs) != 0 || len(p.AddIPs) != 0 {
		t.Fatalf("nothing should be added: %+v", p)
	}
}

func TestReconcilePeersIsAuthoritativeAndIdempotent(t *testing.T) {
	groups := []PeerGroup{{ID: "o", Members: []Binding{
		{Tap: "pt-a", IP: "10.42.1.1"}, {Tap: "pt-b", IP: "10.42.1.2"}}}}
	// From empty: adds both directions.
	p := ReconcilePeers(groups, nil, nil)
	if len(p.AddPairs) != 2 || len(p.AddIPs) != 2 {
		t.Fatalf("first pass: %+v", p)
	}
	// Applied: the next pass is a no-op.
	p2 := ReconcilePeers(groups, p.AddPairs, p.AddIPs)
	if !p2.Empty() {
		t.Fatalf("second pass should be empty, got %+v", p2)
	}
	// A member leaves: its elements are withdrawn, the survivor keeps nothing
	// (a lone member authorises no pair).
	p3 := ReconcilePeers([]PeerGroup{{ID: "o", Members: []Binding{{Tap: "pt-a", IP: "10.42.1.1"}}}},
		p.AddPairs, p.AddIPs)
	if len(p3.DelPairs) != 2 || len(p3.AddPairs) != 0 {
		t.Fatalf("departure should withdraw both directions: %+v", p3)
	}
	// An element the CP never authorised is deleted even mid-membership.
	rogue := append(append([]PeerElem{}, p.AddPairs...), PeerElem{"pt-a", "pt-evil"})
	p4 := ReconcilePeers(groups, rogue, p.AddIPs)
	if len(p4.DelPairs) != 1 || p4.DelPairs[0] != (PeerElem{"pt-a", "pt-evil"}) {
		t.Fatalf("rogue element not withdrawn: %+v", p4)
	}
}

func TestPeerElementArgsAreQuotedForNft(t *testing.T) {
	// ifnames must be quoted (they contain '-'); addresses must NOT be.
	a := strings.Join(AddPeerPairArgs(PeerElem{"pt-a", "pt-b"}), " ")
	if !strings.Contains(a, `{ "pt-a" . "pt-b" }`) {
		t.Fatalf("bridge element not quoted: %s", a)
	}
	i := strings.Join(AddPeerIPArgs(PeerElem{"10.42.1.1", "10.42.1.2"}), " ")
	if !strings.Contains(i, `{ 10.42.1.1 . 10.42.1.2 }`) {
		t.Fatalf("routed element wrongly quoted: %s", i)
	}
	if !strings.Contains(strings.Join(DelPeerPairArgs(PeerElem{"pt-a", "pt-b"}), " "), "delete element bridge") {
		t.Fatal("delete argv is not a delete")
	}
}

// The package header says the rule text and the set reconciliation live here so
// they can be unit-tested natively. Three parts of the peer API were only ever
// reached through cmd/host-agent's recorder, and one of them is the asymmetric
// case that matters: DelPeerPairArgs was covered and DelPeerIPArgs was not.

func TestPeerElementArgsAreSymmetricAcrossAddAndDelete(t *testing.T) {
	e := PeerElem{A: "10.42.0.1", B: "10.42.0.2"}
	add := strings.Join(AddPeerIPArgs(e), " ")
	del := strings.Join(DelPeerIPArgs(e), " ")
	// The delete must name the SAME set and the SAME element as the add, or a
	// withdrawal silently leaves the routed hole open — and the routed layer is
	// the one keyed by ADDRESS, which is recycled.
	if strings.Replace(add, "add element", "delete element", 1) != del {
		t.Fatalf("add and delete disagree:\n  add %q\n  del %q", add, del)
	}
	if !strings.Contains(del, SetPeerIPs) || !strings.Contains(del, FilterTable) {
		t.Fatalf("delete does not name the routed set: %q", del)
	}
	// Addresses are NOT quoted; interface names are. nft rejects the wrong one.
	if strings.Contains(del, `"10.42.0.1"`) {
		t.Fatalf("an ipv4_addr element must not be quoted: %q", del)
	}
	pairDel := strings.Join(DelPeerPairArgs(PeerElem{A: "pt-tap-1", B: "pt-tap-2"}), " ")
	if !strings.Contains(pairDel, `"pt-tap-1"`) {
		t.Fatalf("an ifname element must be quoted: %q", pairDel)
	}
}

func TestPeerElementsReadsBothOrderedPairSets(t *testing.T) {
	doc, err := Parse([]byte(`{"nftables":[
 {"set":{"family":"bridge","name":"peer_pairs","table":"pt_l2_v1","type":["ifname","ifname"],
   "elem":[{"concat":["pt-tap-1","pt-tap-2"]},{"concat":["pt-tap-2","pt-tap-1"]}]}},
 {"set":{"family":"inet","name":"peer_ips","table":"platinum_filter","type":["ipv4_addr","ipv4_addr"],
   "elem":[{"concat":["10.42.0.1","10.42.0.2"]}]}}
]}`))
	if err != nil {
		t.Fatal(err)
	}
	pairs := doc.PeerElements(SetPeerPairs)
	if len(pairs) != 2 {
		t.Fatalf("expected both directions, got %+v", pairs)
	}
	// Neither half is a "value" belonging to the other — they are two endpoints,
	// and reading them as Tap/Val would invite the wrong thing at the call site.
	if pairs[0].A != "pt-tap-1" || pairs[0].B != "pt-tap-2" {
		t.Fatalf("halves swapped or mislabelled: %+v", pairs[0])
	}
	if ips := doc.PeerElements(SetPeerIPs); len(ips) != 1 || ips[0].A != "10.42.0.1" {
		t.Fatalf("routed set: %+v", ips)
	}
	// A set that is not there is empty, not an error — the reconciler runs
	// against a table that may predate these sets.
	if got := doc.PeerElements("nope"); len(got) != 0 {
		t.Fatalf("unknown set returned %+v", got)
	}
}

func TestPeerElemOrderIsTotal(t *testing.T) {
	// ReconcilePeers diffs sorted slices, so the order has to break ties on B as
	// well as A. Sorting only by A would make two elements sharing a first half
	// compare equal, and a plan built from that diff can drop or duplicate one.
	in := []PeerElem{
		{A: "b", B: "a"}, {A: "a", B: "c"}, {A: "a", B: "a"}, {A: "b", B: "b"}, {A: "a", B: "b"},
	}
	sortPeerElems(in)
	want := []PeerElem{
		{A: "a", B: "a"}, {A: "a", B: "b"}, {A: "a", B: "c"}, {A: "b", B: "a"}, {A: "b", B: "b"},
	}
	for i := range want {
		if in[i] != want[i] {
			t.Fatalf("position %d: got %+v want %+v (full: %+v)", i, in[i], want[i], in)
		}
	}
}

// A member missing one of its two addresses is skipped FOR THAT LAYER rather
// than guessed at — the documented behaviour, and the branch coverage said no
// test had ever taken it.
//
// It is reachable in production: stageTapBindings registers a TAP before the
// VM's IP is known, so the CP can name a sandbox whose agent-side record is
// half-populated for a moment. Emitting a half-pair there would put an element
// naming an interface with no bound address into an allowlist.
func TestDesiredPeerElemsSkipsAHalfPopulatedMember(t *testing.T) {
	// Two full members and one with a TAP but no IP: the bridge layer sees
	// three, the routed layer sees two.
	pairs, ips := DesiredPeerElems([]PeerGroup{{
		ID: "org_1",
		Members: []Binding{
			{Tap: "pt-tap-1", IP: "10.42.0.1"},
			{Tap: "pt-tap-2", IP: "10.42.0.2"},
			{Tap: "pt-tap-3"}, // TAP staged, address not yet known
		},
	}})
	if len(pairs) != 6 { // 3 members, both directions
		t.Fatalf("bridge layer: expected 6 ordered pairs, got %d: %+v", len(pairs), pairs)
	}
	if len(ips) != 2 { // only the two members that HAVE an address
		t.Fatalf("routed layer: expected 2, got %d: %+v", len(ips), ips)
	}
	for _, e := range ips {
		if e.A == "" || e.B == "" {
			t.Fatalf("an empty address reached the routed set: %+v", e)
		}
	}

	// And the mirror case: an address with no TAP contributes to the routed
	// layer only.
	pairs2, ips2 := DesiredPeerElems([]PeerGroup{{
		ID: "org_1",
		Members: []Binding{
			{Tap: "pt-tap-1", IP: "10.42.0.1"},
			{IP: "10.42.0.9"}, // known address, no interface yet
		},
	}})
	if len(pairs2) != 0 {
		t.Fatalf("one usable TAP cannot pair with anything, got %+v", pairs2)
	}
	if len(ips2) != 2 {
		t.Fatalf("routed layer: expected both directions, got %+v", ips2)
	}
	for _, e := range pairs2 {
		if e.A == "" || e.B == "" {
			t.Fatalf("an empty interface name reached the bridge set: %+v", e)
		}
	}
}

// DesiredPeerElems dedups, and nothing had ever made it do so.
//
// The control plane should not name a sandbox twice in one group — buildPeerGroups
// dedups on its side — but this package does not get to assume that. Two members
// resolving to the same TAP or the same address is also what a half-finished
// migration looks like from here: the old and the new record briefly agree.
//
// Without the dedup the plan carries the same element twice. `nft add element`
// tolerates that, but ReconcilePeers diffs the plan against what is installed,
// and a want-list containing duplicates makes "installed exactly once" and
// "wanted twice" disagree forever — a reconcile that never converges and
// rewrites the same element on every 60s tick.
func TestDesiredPeerElemsDedupsRepeatedMembers(t *testing.T) {
	pairs, ips := DesiredPeerElems([]PeerGroup{{
		ID: "org_1",
		Members: []Binding{
			{Tap: "pt-tap-1", IP: "10.42.0.1"},
			{Tap: "pt-tap-2", IP: "10.42.0.2"},
			{Tap: "pt-tap-1", IP: "10.42.0.1"}, // the same sandbox again
		},
	}})
	// Two distinct members, both directions: two pairs, not four.
	if len(pairs) != 2 {
		t.Fatalf("expected 2 ordered pairs after dedup, got %d: %+v", len(pairs), pairs)
	}
	if len(ips) != 2 {
		t.Fatalf("expected 2 routed elements after dedup, got %d: %+v", len(ips), ips)
	}
	for _, set := range [][]PeerElem{pairs, ips} {
		seen := map[PeerElem]int{}
		for _, e := range set {
			seen[e]++
			if seen[e] > 1 {
				t.Fatalf("element emitted %d times: %+v", seen[e], e)
			}
		}
	}

	// AND THE CONSEQUENCE, stated as the assertion: a plan built from a group
	// with repeats must converge. Reconcile what it wants, then reconcile again
	// against exactly that — the second pass must be empty.
	first := ReconcilePeers([]PeerGroup{{
		ID: "org_1",
		Members: []Binding{
			{Tap: "pt-tap-1", IP: "10.42.0.1"},
			{Tap: "pt-tap-1", IP: "10.42.0.1"},
			{Tap: "pt-tap-2", IP: "10.42.0.2"},
		},
	}}, nil, nil)
	second := ReconcilePeers([]PeerGroup{{
		ID: "org_1",
		Members: []Binding{
			{Tap: "pt-tap-1", IP: "10.42.0.1"},
			{Tap: "pt-tap-1", IP: "10.42.0.1"},
			{Tap: "pt-tap-2", IP: "10.42.0.2"},
		},
	}}, first.AddPairs, first.AddIPs)
	if !second.Empty() {
		t.Fatalf("a group with a repeated member never converges: %+v", second)
	}
}

// DEV, 2026-09-04: a bridge table from before peering — tap sets, chains, the
// drop, every check green — and `add element bridge pt_l2_v1 peer_pairs`
// failing "No such file or directory" on every reconcile, forever, because
// nothing required the set. VerifyL2 must fail on that table so the install
// script (which flushes the chain and re-adds accept-then-drop) runs again.
func TestVerifyL2RequiresPeerSet(t *testing.T) {
	noSet := strings.Replace(goodBridgeJSON, `"name":"peer_pairs","table":"pt_l2_v1"`, `"name":"peer_pairs_old","table":"pt_l2_v1"`, 1)
	err := VerifyL2(mustParse(t, noSet))
	if err == nil || !strings.Contains(err.Error(), "peer_pairs missing") {
		t.Fatalf("a table without peer_pairs must not verify, got %v", err)
	}
	// Missing is repaired by re-applying the script (`add set` creates it, the
	// flush puts the accept ahead of the drop) — NOT by deleting the table,
	// which would also throw away every tap_ip/tap_mac element.
	if NeedsRebuild(mustParse(t, noSet)) {
		t.Fatal("a missing peer set must re-apply the script, not rebuild the table")
	}
	// A peer set with the WRONG key type cannot be `add set`-ed over (nft
	// errors); that one is a rebuild.
	wrongType := strings.Replace(goodBridgeJSON, `"name":"peer_pairs","table":"pt_l2_v1","type":["ifname","ifname"]`, `"name":"peer_pairs","table":"pt_l2_v1","type":["ifname"]`, 1)
	if !NeedsRebuild(mustParse(t, wrongType)) {
		t.Fatal("a peer set with the wrong key type must rebuild the table")
	}
	if err := VerifyL2(mustParse(t, wrongType)); err == nil {
		t.Fatal("a peer set with the wrong key type must not verify")
	}
}

// The set present, the accept rule present, and dead: it sits AFTER the drop,
// which is what `add rule` onto an existing chain produces. Verification must
// see the ORDER, not the inventory.
func TestVerifyL2PeerAcceptMustPrecedeDrop(t *testing.T) {
	reordered := goodBridgeHead + bridgeDropRule + ",\n" + bridgePeerAcceptRule + "\n]}"
	err := VerifyL2(mustParse(t, reordered))
	if err == nil || !strings.Contains(err.Error(), "ahead of the drop") {
		t.Fatalf("an accept behind the drop must not verify, got %v", err)
	}
	// And a chain with the drop but no accept at all — the pre-peering shape.
	noAccept := goodBridgeHead + bridgeDropRule + "\n]}"
	if err := VerifyL2(mustParse(t, noAccept)); err == nil || !strings.Contains(err.Error(), "ahead of the drop") {
		t.Fatalf("a drop-only chain must not verify, got %v", err)
	}
	if d := mustParse(t, goodBridgeJSON); !d.hasSetAcceptBeforeDrop(FwdChain, SetPeerPairs) {
		t.Fatal("the healthy fixture must satisfy the order check (else every claim above is vacuous)")
	}
}

// Same two claims for the routed chain: no peer_ips set, or the accept behind
// the drop, and VerifyL3 must fail so L3Ruleset re-applies (it flushes too).
func TestVerifyL3RequiresPeerSetAheadOfDrop(t *testing.T) {
	noSet := strings.Replace(goodFilterJSON, `"name":"peer_ips","table":"platinum_filter"`, `"name":"peer_ips_old","table":"platinum_filter"`, 1)
	if err := VerifyL3(mustParse(t, noSet), IP6Egress{}); err == nil || !strings.Contains(err.Error(), "peer_ips missing") {
		t.Fatalf("a filter table without peer_ips must not verify, got %v", err)
	}
	reordered := goodFilterHead + filterDropRule + ",\n" + filterPeerAcceptRule + "\n]}"
	if err := VerifyL3(mustParse(t, reordered), IP6Egress{}); err == nil || !strings.Contains(err.Error(), "ahead of the drop") {
		t.Fatalf("a routed accept behind the drop must not verify, got %v", err)
	}
	wrongType := strings.Replace(goodFilterJSON, `"type":["ipv4_addr","ipv4_addr"]`, `"type":["ipv4_addr"]`, 1)
	if err := VerifyL3(mustParse(t, wrongType), IP6Egress{}); err == nil || !strings.Contains(err.Error(), "key type") {
		t.Fatalf("a peer_ips set with the wrong key type must not verify, got %v", err)
	}
}

// The repair path itself: BOTH install scripts flush their chain before adding
// accept-then-drop, so a re-apply onto an old chain yields the right order and
// never a second drop. Pin it — remove the flush and the fixes above would
// "fix" dev into a chain whose accept is dead.
func TestRulesetsFlushBeforeReAddingRules(t *testing.T) {
	for _, c := range []struct{ name, script, flush, accept, drop string }{
		{"L2", L2Ruleset(), "flush chain bridge pt_l2_v1 xtenant", "@peer_pairs counter name c_peer accept", "counter name c_xtenant drop"},
		{"L3", L3Ruleset(IP6Egress{}), "flush chain inet platinum_filter pt_xtenant", "@peer_ips counter name c_peer_routed accept", "counter name c_xtenant_routed drop"},
	} {
		f, a, d := strings.Index(c.script, c.flush), strings.Index(c.script, c.accept), strings.Index(c.script, c.drop)
		if f < 0 || a < 0 || d < 0 {
			t.Fatalf("%s: script lacks flush/accept/drop (%d %d %d):\n%s", c.name, f, a, d, c.script)
		}
		if !(f < a && a < d) {
			t.Fatalf("%s: want flush < accept < drop, got %d %d %d", c.name, f, a, d)
		}
	}
}
