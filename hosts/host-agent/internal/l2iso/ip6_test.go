package l2iso

import (
	"net/netip"
	"strings"
	"testing"
)

// ── guest IPv6 ──────────────────────────────────────────────────────────────
// Every guest's IPv6 address is derived from its IPv4 one inside a private /64,
// and the host forwards it only out the uplink, masqueraded. These pin the
// derivation, the shape of each rule, and the read-back that decides whether a
// host re-applies them.

func TestGuestIP6DerivesFromIPv4(t *testing.T) {
	for v4, want := range map[string]string{
		"10.42.1.5":     "fd11:17ec:184c::a2a:105",
		"10.42.0.5":     "fd11:17ec:184c::a2a:5",
		"10.42.255.254": "fd11:17ec:184c::a2a:fffe",
		" 10.42.50.1 ":  "fd11:17ec:184c::a2a:3201",
	} {
		got, ok := GuestIP6(v4)
		if !ok || got != want {
			t.Fatalf("GuestIP6(%q) = %q,%v want %q", v4, got, ok, want)
		}
	}
	for _, bad := range []string{"", "10.43.1.5", "192.168.1.1", "fd11:17ec:184c::1", "::ffff:10.42.1.5", "garbage"} {
		if got, ok := GuestIP6(bad); ok {
			t.Fatalf("GuestIP6(%q) = %q, want no address for a non-pool input", bad, got)
		}
	}
}

// Uniqueness is the IPv4 allocator's; the derivation must not lose it, must
// stay inside the prefix, and must never land on the gateway.
func TestGuestIP6IsInjectiveAndNeverTheGateway(t *testing.T) {
	prefix := netip.MustParsePrefix(GuestPrefix6)
	seen := map[string]string{}
	for n := (1 << 8) | 1; n <= (255<<8)|254; n++ {
		lo := n & 0xff
		if lo == 0 || lo == 255 {
			continue
		}
		v4 := encodeTestIP(n)
		v6, ok := GuestIP6(v4)
		if !ok {
			t.Fatalf("GuestIP6(%s) failed", v4)
		}
		if prev, dup := seen[v6]; dup {
			t.Fatalf("%s and %s both derive %s", prev, v4, v6)
		}
		seen[v6] = v4
		if !prefix.Contains(netip.MustParseAddr(v6)) {
			t.Fatalf("%s is outside %s", v6, GuestPrefix6)
		}
		if v6 == GatewayIP6 {
			t.Fatalf("%s derives the gateway address", v4)
		}
	}
	if !prefix.Contains(netip.MustParseAddr(GatewayIP6)) || prefix.Bits() != GuestPrefixLen6 {
		t.Fatal("the gateway must be on-link in the guest prefix")
	}
	// A ULA, so guests keep preferring IPv4 for every dual-stack destination.
	if !netip.MustParsePrefix("fc00::/7").Contains(prefix.Addr()) {
		t.Fatalf("%s must be a ULA (see the package comment)", GuestPrefix6)
	}
}

func encodeTestIP(n int) string {
	return netip.AddrFrom4([4]byte{10, 42, byte(n >> 8), byte(n)}).String()
}

// nft echoes ipv6 set elements in canonical form, whatever form they were
// added in (verbatim, nft v1.0.9: added as FD11:17EC:184C:0:0:0:a2a:fffe).
// The derivation has to produce that same string or every reconcile churns.
func TestGuestIP6MatchesNftElementForm(t *testing.T) {
	const verbatim = `{"nftables": [{"set": {"family": "bridge", "name": "tap_ip6", "table": "pt_l2_v1", "type": ["ifname", "ipv6_addr"], "handle": 3, "elem": [{"concat": ["pt-tap-101", "fd11:17ec:184c::a2a:105"]}, {"concat": ["pt-clo-260", "fd11:17ec:184c::a2a:fffe"]}]}}]}`
	got := mustParse(t, verbatim).Elements(SetTapIP6)
	want := []Elem{{Tap: "pt-clo-260", Val: "fd11:17ec:184c::a2a:fffe"}, {Tap: "pt-tap-101", Val: "fd11:17ec:184c::a2a:105"}}
	if len(got) != 2 || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("Elements(tap_ip6) = %v want %v", got, want)
	}
	add, del := ReconcileIP6([]Binding{{Tap: "pt-tap-101", IP: "10.42.1.5"}, {Tap: "pt-clo-260", IP: "10.42.255.254"}}, got, nil)
	if len(add)+len(del) != 0 {
		t.Fatalf("a steady state read back from nft must reconcile to nothing: +%v -%v", add, del)
	}
}

func TestIP6RulesOn(t *testing.T) {
	rules := IP6Rules(IP6Egress{Uplink: "eno1"})
	if len(rules) != 6 {
		t.Fatalf("want 6 rules, got %d:\n%s", len(rules), strings.Join(rules, "\n"))
	}
	for _, r := range rules {
		if strings.Contains(r, "accept") {
			t.Fatalf("pt_xtenant only refuses; an accept here would end the chain early: %q", r)
		}
		if !strings.HasPrefix(r, "meta nfproto ipv6 ") || !strings.Contains(r, "counter name "+CounterIP6Forward) {
			t.Fatalf("every guest IPv6 rule is IPv6-only and counted: %q", r)
		}
	}
	// ORDER: the forged-source drop comes first, so nothing that follows ever
	// sends an ICMPv6 error to an address the guest made up.
	if !strings.Contains(rules[0], `iifname "pt-br0" ip6 saddr != fd11:17ec:184c::/64`) || !strings.HasSuffix(rules[0], " drop") {
		t.Fatalf("rule 1 must drop a guest source outside the prefix: %q", rules[0])
	}
	for i, want := range []string{
		`iifname "pt-br0" oifname != "eno1"`, // includes guest-to-guest through the host
		`iifname "pt-br0" ip6 daddr != 2000::/3`,
		`iifname "pt-br0" ip6 daddr 2002::/16`, // 6to4 embeds 169.254.169.254
	} {
		if r := rules[i+1]; !strings.Contains(r, want) || !strings.HasSuffix(r, "reject with icmpv6 type admin-prohibited") {
			t.Fatalf("rule %d = %q, want %q refused with an ICMPv6 error", i+2, r, want)
		}
	}
	if !strings.Contains(rules[4], `oifname "pt-br0" ip6 daddr != fd11:17ec:184c::/64`) || !strings.HasSuffix(rules[4], " drop") {
		t.Fatalf("rule 5 must drop anything towards the bridge outside the prefix: %q", rules[4])
	}
	if !strings.Contains(rules[5], `oifname "pt-br0" ct state != { established, related }`) || !strings.HasSuffix(rules[5], " drop") {
		t.Fatalf("rule 6 must stop the internet opening connections to a guest: %q", rules[5])
	}
}

func TestIP6RulesOffForwardsNothing(t *testing.T) {
	rules := IP6Rules(IP6Egress{})
	if len(rules) != 3 {
		t.Fatalf("want 3 rules, got %d", len(rules))
	}
	if !strings.Contains(rules[0], `iifname "pt-br0" ip6 saddr fd11:17ec:184c::/64`) || !strings.HasSuffix(rules[0], "reject with icmpv6 type admin-prohibited") {
		t.Fatalf("a guest carrying its address onto a host without IPv6 must fail fast: %q", rules[0])
	}
	if rules[1] != `meta nfproto ipv6 iifname "pt-br0" counter name c_ip6_fwd drop` ||
		rules[2] != `meta nfproto ipv6 oifname "pt-br0" counter name c_ip6_fwd drop` {
		t.Fatalf("off must drop all guest IPv6 both ways (#1490):\n%s", strings.Join(rules, "\n"))
	}
}

// Every generation carries its own tag, and anything that changes the rules
// changes the tag, so a host can never keep an old generation under a new
// agent, a lost uplink, or a different one.
func TestIP6TagIdentifiesTheGeneration(t *testing.T) {
	tags := map[string]string{}
	for _, e := range []IP6Egress{{}, {Uplink: "eno1"}, {Uplink: "eno12399np0"}} {
		tag := IP6Tag(IP6Rules(e))
		if !strings.HasPrefix(tag, ip6CommentPrefix) {
			t.Fatalf("tag %q lacks %q", tag, ip6CommentPrefix)
		}
		if prev, dup := tags[tag]; dup {
			t.Fatalf("%+v and %s share tag %s", e, prev, tag)
		}
		tags[tag] = e.Uplink
		rs := L3Ruleset(e)
		if n := strings.Count(rs, "comment \""+tag+"\""); n != len(IP6Rules(e)) {
			t.Fatalf("%+v: %d rules carry the tag, want %d:\n%s", e, n, len(IP6Rules(e)), rs)
		}
	}
	// The tags are pinned by the read-back fixtures below; a change to the rule
	// text has to update those (i.e. be looked at), not slide through.
	if got := IP6Tag(IP6Rules(IP6Egress{})); got != "pt-ip6 f8f6f741" {
		t.Fatalf("off tag = %q; rule text changed, refresh the verbatim fixtures", got)
	}
	if got := IP6Tag(IP6Rules(IP6Egress{Uplink: "eno1"})); got != "pt-ip6 91e37ba0" {
		t.Fatalf("on tag = %q; rule text changed, refresh the verbatim fixtures", got)
	}
}

func TestL3RulesetOrdersTheIP6GateBetweenPeerAndRoutedDrop(t *testing.T) {
	for _, e := range []IP6Egress{{}, {Uplink: "eno1"}} {
		rs := L3Ruleset(e)
		peer := strings.Index(rs, "@peer_ips counter name c_peer_routed accept")
		first := strings.Index(rs, IP6Rules(e)[0])
		xt := strings.Index(rs, "counter name c_xtenant_routed drop")
		if !(peer >= 0 && peer < first && first < xt) {
			t.Fatalf("%+v: want peer accept < IPv6 gate < routed drop, got %d %d %d", e, peer, first, xt)
		}
	}
}

// Verbatim `nft -j` output for the guest IPv6 rules ON with uplink eno1 (nft
// v1.0.9, applied in a scratch netns on a dev host, 2026-10-08).
const filterIP6OnRules = ` {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","handle":16,"comment":"pt-ip6 91e37ba0","expr":[{"match":{"op":"==","left":{"meta":{"key":"iifname"}},"right":"pt-br0"}},{"match":{"op":"!=","left":{"payload":{"protocol":"ip6","field":"saddr"}},"right":{"prefix":{"addr":"fd11:17ec:184c::","len":64}}}},{"counter":"c_ip6_fwd"},{"drop":null}]}},
 {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","handle":17,"comment":"pt-ip6 91e37ba0","expr":[{"match":{"op":"==","left":{"meta":{"key":"nfproto"}},"right":"ipv6"}},{"match":{"op":"==","left":{"meta":{"key":"iifname"}},"right":"pt-br0"}},{"match":{"op":"!=","left":{"meta":{"key":"oifname"}},"right":"eno1"}},{"counter":"c_ip6_fwd"},{"reject":{"type":"icmpv6","expr":"admin-prohibited"}}]}},
 {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","handle":18,"comment":"pt-ip6 91e37ba0","expr":[{"match":{"op":"==","left":{"meta":{"key":"iifname"}},"right":"pt-br0"}},{"match":{"op":"!=","left":{"payload":{"protocol":"ip6","field":"daddr"}},"right":{"prefix":{"addr":"2000::","len":3}}}},{"counter":"c_ip6_fwd"},{"reject":{"type":"icmpv6","expr":"admin-prohibited"}}]}},
 {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","handle":19,"comment":"pt-ip6 91e37ba0","expr":[{"match":{"op":"==","left":{"meta":{"key":"iifname"}},"right":"pt-br0"}},{"match":{"op":"==","left":{"payload":{"protocol":"ip6","field":"daddr"}},"right":{"prefix":{"addr":"2002::","len":16}}}},{"counter":"c_ip6_fwd"},{"reject":{"type":"icmpv6","expr":"admin-prohibited"}}]}},
 {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","handle":20,"comment":"pt-ip6 91e37ba0","expr":[{"match":{"op":"==","left":{"meta":{"key":"oifname"}},"right":"pt-br0"}},{"match":{"op":"!=","left":{"payload":{"protocol":"ip6","field":"daddr"}},"right":{"prefix":{"addr":"fd11:17ec:184c::","len":64}}}},{"counter":"c_ip6_fwd"},{"drop":null}]}},
 {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","handle":22,"comment":"pt-ip6 91e37ba0","expr":[{"match":{"op":"==","left":{"meta":{"key":"nfproto"}},"right":"ipv6"}},{"match":{"op":"==","left":{"meta":{"key":"oifname"}},"right":"pt-br0"}},{"match":{"op":"!=","left":{"ct":{"key":"state"}},"right":{"set":["established","related"]}}},{"counter":"c_ip6_fwd"},{"drop":null}]}}`

var onFilterJSON = goodFilterHead + filterPeerAcceptRule + ",\n" + filterIP6OnRules + ",\n" + filterDropRule + "\n]}"

func TestVerifyL3FollowsTheIP6State(t *testing.T) {
	on, off := IP6Egress{Uplink: "eno1"}, IP6Egress{}
	if err := VerifyL3(mustParse(t, onFilterJSON), on); err != nil {
		t.Fatalf("the ON rules read back from nft must verify ON: %v", err)
	}
	if err := VerifyL3(mustParse(t, goodFilterJSON), off); err != nil {
		t.Fatalf("the OFF rules read back from nft must verify OFF: %v", err)
	}
	// Each state's rules fail the other state, and a different uplink, so the
	// switch is one flush-and-add transaction rather than a drift.
	for _, c := range []struct {
		name string
		doc  string
		e    IP6Egress
	}{
		{"on rules, off wanted", onFilterJSON, off},
		{"off rules, on wanted", goodFilterJSON, on},
		{"on rules, other uplink wanted", onFilterJSON, IP6Egress{Uplink: "eno2"}},
	} {
		if err := VerifyL3(mustParse(t, c.doc), c.e); err == nil {
			t.Fatalf("%s: must not verify", c.name)
		}
	}
	// One rule of the generation missing (a partial apply, or a hand edit).
	missing := goodFilterHead + filterPeerAcceptRule + ",\n" + strings.SplitN(filterIP6OnRules, ",\n", 2)[1] + ",\n" + filterDropRule + "\n]}"
	if err := VerifyL3(mustParse(t, missing), on); err == nil || !strings.Contains(err.Error(), "5 of the 6") {
		t.Fatalf("a missing rule must not verify, got %v", err)
	}
	// A stale generation alongside the current one.
	stale := goodFilterHead + filterPeerAcceptRule + ",\n" + filterIP6OnRules + ",\n" + filterIP6InRule + ",\n" + filterDropRule + "\n]}"
	if err := VerifyL3(mustParse(t, stale), on); err == nil || !strings.Contains(err.Error(), "pt-ip6 f8f6f741") {
		t.Fatalf("a rule of another generation must not verify, got %v", err)
	}
	// The untagged #1490 chain every host runs today re-applies once.
	legacy := goodFilterHead + filterPeerAcceptRule + ",\n" +
		strings.ReplaceAll(filterIP6InRule+",\n"+filterIP6OutRule, `"comment":"pt-ip6 f8f6f741",`, "") + ",\n" + filterDropRule + "\n]}"
	for _, e := range []IP6Egress{off, on} {
		if err := VerifyL3(mustParse(t, legacy), e); err == nil {
			t.Fatalf("the #1490 chain must re-apply for %+v", e)
		}
	}
}

// OFF reads the meaning as well as the tag: a correctly tagged chain whose
// drop was turned into an accept still forwards guest IPv6.
func TestVerifyL3OffStillReadsTheDrops(t *testing.T) {
	accepting := strings.Replace(goodFilterJSON, `"oifname"}},"right":"pt-br0"}},{"counter":"c_ip6_fwd"},{"drop":null}`,
		`"oifname"}},"right":"pt-br0"}},{"counter":"c_ip6_fwd"},{"accept":null}`, 1)
	if err := VerifyL3(mustParse(t, accepting), IP6Egress{}); err == nil {
		t.Fatal("an OFF chain that accepts towards the bridge must not verify")
	}
}

func TestNat6(t *testing.T) {
	rs := Nat6Ruleset("eno1")
	for _, want := range []string{
		"add table ip6 pt_nat6",
		"add chain ip6 pt_nat6 postrouting { type nat hook postrouting priority 100 ; policy accept ; }",
		"flush chain ip6 pt_nat6 postrouting",
		`add rule ip6 pt_nat6 postrouting oifname "eno1" ip6 saddr fd11:17ec:184c::/64 counter masquerade comment "pt-ip6 f8360321"`,
	} {
		if !strings.Contains(rs, want) {
			t.Fatalf("Nat6Ruleset lacks %q:\n%s", want, rs)
		}
	}
	if strings.Contains(L2Ruleset()+L3Ruleset(IP6Egress{Uplink: "eno1"}), "masquerade") {
		t.Fatal("the masquerade lives in its own table, never in a table 03-network.sh recreates")
	}
	// Verbatim `nft -j list table ip6 pt_nat6` (nft v1.0.9, dev host netns).
	const verbatim = `{"nftables":[
 {"table":{"family":"ip6","name":"pt_nat6","handle":1}},
 {"chain":{"family":"ip6","table":"pt_nat6","name":"postrouting","handle":1,"type":"nat","hook":"postrouting","prio":100,"policy":"accept"}},
 {"rule":{"family":"ip6","table":"pt_nat6","chain":"postrouting","handle":3,"comment":"pt-ip6 f8360321","expr":[{"match":{"op":"==","left":{"meta":{"key":"oifname"}},"right":"eno1"}},{"match":{"op":"==","left":{"payload":{"protocol":"ip6","field":"saddr"}},"right":{"prefix":{"addr":"fd11:17ec:184c::","len":64}}}},{"counter":{"packets":0,"bytes":0}},{"masquerade":null}]}}]}`
	if err := VerifyNat6(mustParse(t, verbatim), "eno1"); err != nil {
		t.Fatalf("VerifyNat6 on what nft echoes: %v", err)
	}
	if err := VerifyNat6(mustParse(t, verbatim), "eno2"); err == nil {
		t.Fatal("a masquerade out another interface must not verify")
	}
	if err := VerifyNat6(mustParse(t, `{"nftables":[]}`), "eno1"); err == nil {
		t.Fatal("a missing table must not verify")
	}
	wrongHook := strings.Replace(verbatim, `"prio":100`, `"prio":0`, 1)
	if err := VerifyNat6(mustParse(t, wrongHook), "eno1"); err == nil {
		t.Fatal("a chain at the wrong priority must not verify")
	}
}

func TestDocumentCarriesNat6OnlyWhenOn(t *testing.T) {
	if strings.Contains(Document(ModeEnforce, IP6Egress{}), Nat6Table) {
		t.Fatal("OFF must not program the masquerade")
	}
	if !strings.Contains(Document(ModeEnforce, IP6Egress{Uplink: "eno1"}), Nat6Table) {
		t.Fatal("ON must program the masquerade")
	}
}

func TestValidUplink(t *testing.T) {
	for _, ok := range []string{"eno1", "eno12399np0", "enp5s0f1", "bond0.100", "wg-mesh"} {
		if !ValidUplink(ok) {
			t.Fatalf("ValidUplink(%q) = false", ok)
		}
	}
	for _, bad := range []string{"", `eno1" accept`, "a b", "this-name-is-too-long", "eno1;", "eno1\n"} {
		if ValidUplink(bad) {
			t.Fatalf("ValidUplink(%q) = true; it would be written into an nft script", bad)
		}
	}
}

func TestAntispoofIP6Rules(t *testing.T) {
	rules := AntispoofRules(ModeEnforce)
	src, ext, nd := rules[5], rules[6], rules[7]
	if !strings.Contains(src, "ip6 saddr != { ::, fe80::/10 }") || !strings.Contains(src, "meta iifname . ip6 saddr != @"+SetTapIP6) {
		t.Fatalf("IPv6 source rule must bind to tap_ip6 and leave link-local/DAD open: %q", src)
	}
	if !strings.Contains(ext, "ip6 nexthdr { 0, 43, 44, 60 }") {
		t.Fatalf("IPv6 ND extension-header guard missing: %q", ext)
	}
	if !strings.Contains(nd, "icmpv6 type nd-neighbor-advert") || !strings.Contains(nd, "meta iifname . icmpv6 taddr != @"+SetTapIP6) {
		t.Fatalf("a neighbour advertisement must only claim the TAP's own address: %q", nd)
	}
	for _, r := range AntispoofRules(ModeAudit)[5:] {
		if strings.Contains(r, "drop") {
			t.Fatalf("audit counts only: %q", r)
		}
	}
	if !strings.Contains(L2Ruleset(), "add set bridge pt_l2_v1 tap_ip6 { type ifname . ipv6_addr ; }") {
		t.Fatal("L2Ruleset must create tap_ip6")
	}
}

func TestVerifyL2RequiresTapIP6(t *testing.T) {
	noSet := strings.Replace(goodBridgeJSON, `"name":"tap_ip6"`, `"name":"tap_ip6_old"`, 1)
	if err := VerifyL2(mustParse(t, noSet)); err == nil || !strings.Contains(err.Error(), "tap_ip6 missing") {
		t.Fatalf("a table without tap_ip6 must not verify, got %v", err)
	}
	if NeedsRebuild(mustParse(t, noSet)) {
		t.Fatal("a missing tap_ip6 re-applies the script (add set), it never rebuilds the table")
	}
	wrongType := strings.Replace(goodBridgeJSON, `"type":["ifname","ipv6_addr"]`, `"type":["ifname","ipv4_addr"]`, 1)
	if !NeedsRebuild(mustParse(t, wrongType)) {
		t.Fatal("a tap_ip6 with the wrong key type must rebuild the table")
	}
}

func TestReconcileIP6(t *testing.T) {
	b := []Binding{{Tap: "pt-tap-1", IP: "10.42.0.5", MAC: "02:42:00:00:00:05"}}
	add, del := ReconcileIP6(b, nil, []string{"pt-tap-1"})
	if len(add) != 1 || add[0] != (Elem{Tap: "pt-tap-1", Val: "fd11:17ec:184c::a2a:5"}) || len(del) != 0 {
		t.Fatalf("missing element: +%v -%v", add, del)
	}
	// Same TAP, another address (a recycled TAP name): corrected, never kept.
	add, del = ReconcileIP6(b, []Elem{{Tap: "pt-tap-1", Val: "fd11:17ec:184c::a2a:9"}}, []string{"pt-tap-1"})
	if len(del) != 1 || del[0].Val != "fd11:17ec:184c::a2a:9" || len(add) != 1 {
		t.Fatalf("stale element for a live TAP: +%v -%v", add, del)
	}
	// Unknown TAP still on the bridge (mid-spawn, or a clone's baked address).
	if add, del = ReconcileIP6(nil, []Elem{{Tap: "pt-tap-2", Val: "fd11:17ec:184c::a2a:7"}}, []string{"pt-tap-2"}); len(add)+len(del) != 0 {
		t.Fatalf("a live port's element must be left alone: +%v -%v", add, del)
	}
	// Gone from truth and bridge.
	if _, del = ReconcileIP6(nil, []Elem{{Tap: "pt-tap-3", Val: "fd11:17ec:184c::a2a:8"}}, nil); len(del) != 1 {
		t.Fatalf("a dead element must be reaped: -%v", del)
	}
	// A non-canonical spelling of the right address is the right address.
	if add, del = ReconcileIP6(b, []Elem{{Tap: "pt-tap-1", Val: "FD11:17EC:184C:0:0:0:A2A:5"}}, []string{"pt-tap-1"}); len(add)+len(del) != 0 {
		t.Fatalf("spelling must not churn: +%v -%v", add, del)
	}
	// A binding with no usable IPv4 derives nothing (and so binds nothing).
	if add, _ = ReconcileIP6([]Binding{{Tap: "pt-tap-4", MAC: "02:42:00:00:00:06"}}, nil, nil); len(add) != 0 {
		t.Fatalf("no IPv4, no IPv6: %v", add)
	}
}
