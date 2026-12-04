package rcrelay

import (
	"net/netip"
	"strings"
	"testing"
)

// Rulesets below are `nft -j list ruleset` output, trimmed to the input hook
// and shaped like a live host's (the rig's platinum-jang, 4 Dec 2026): the
// agent's pt_guest_in and pt_build_in, the host's own platinum_filter input
// (01-bootstrap.sh) with its jump to vsock_rpc, and iptables-nft's ip filter
// INPUT with a tailscale chain.

var probe = Probe{
	Iface: "pt-br0",
	Src:   netip.MustParseAddr("10.42.7.9"),
	Dst:   netip.MustParseAddr("10.42.0.1"),
	DPort: 7470,
}

const (
	chains = `
{"chain":{"family":"inet","table":"platinum_filter","name":"input","hook":"input","prio":0,"policy":"accept","type":"filter"}},
{"chain":{"family":"inet","table":"platinum_filter","name":"vsock_rpc"}},
{"chain":{"family":"inet","table":"platinum_filter","name":"pt_guest_in","hook":"input","prio":-10,"policy":"accept","type":"filter"}},
{"chain":{"family":"inet","table":"platinum_filter","name":"pt_build_in","hook":"input","prio":-10,"policy":"accept","type":"filter"}},
{"chain":{"family":"ip","table":"filter","name":"INPUT","hook":"input","prio":0,"policy":"accept","type":"filter"}},
{"chain":{"family":"ip","table":"filter","name":"ts-input"}},
{"chain":{"family":"ip6","table":"filter","name":"INPUT","hook":"input","prio":0,"policy":"drop","type":"filter"}},
{"chain":{"family":"inet","table":"platinum_filter","name":"forward","hook":"forward","prio":0,"policy":"drop","type":"filter"}},
`
	vsockRPC = `
{"rule":{"family":"inet","table":"platinum_filter","chain":"vsock_rpc","expr":[{"match":{"op":"==","left":{"payload":{"protocol":"ip","field":"saddr"}},"right":"192.0.2.10"}},{"accept":null}]}},
{"rule":{"family":"inet","table":"platinum_filter","chain":"vsock_rpc","expr":[{"drop":null}]}},
`
	// The host's own input chain, without the installer's cache rule.
	hostInputHead = `
{"rule":{"family":"inet","table":"platinum_filter","chain":"input","expr":[{"match":{"op":"==","left":{"meta":{"key":"iifname"}},"right":"wg-sfs"}},{"accept":null}]}},
{"rule":{"family":"inet","table":"platinum_filter","chain":"input","expr":[{"match":{"op":"==","left":{"payload":{"protocol":"tcp","field":"dport"}},"right":18048}},{"jump":{"target":"vsock_rpc"}}]}},
{"rule":{"family":"inet","table":"platinum_filter","chain":"input","expr":[{"match":{"op":"==","left":{"ct":{"key":"state"}},"right":{"set":["established","related"]}}},{"accept":null}]}},
{"rule":{"family":"inet","table":"platinum_filter","chain":"input","expr":[{"match":{"op":"==","left":{"meta":{"key":"iifname"}},"right":"lo"}},{"accept":null}]}},
{"rule":{"family":"inet","table":"platinum_filter","chain":"input","expr":[{"match":{"op":"==","left":{"payload":{"protocol":"ip","field":"protocol"}},"right":"icmp"}},{"accept":null}]}},
{"rule":{"family":"inet","table":"platinum_filter","chain":"input","expr":[{"match":{"op":"==","left":{"payload":{"protocol":"ip6","field":"nexthdr"}},"right":"ipv6-icmp"}},{"accept":null}]}},
{"rule":{"family":"inet","table":"platinum_filter","chain":"input","expr":[{"match":{"op":"==","left":{"payload":{"protocol":"tcp","field":"dport"}},"right":{"set":[22,80,443,3000,8080]}}},{"accept":null}]}},
{"rule":{"family":"inet","table":"platinum_filter","chain":"input","expr":[{"match":{"op":"==","left":{"payload":{"protocol":"tcp","field":"dport"}},"right":{"range":[20000,29999]}}},{"accept":null}]}},
`
	hostInputDrop = `
{"rule":{"family":"inet","table":"platinum_filter","chain":"input","expr":[{"match":{"op":"in","left":{"ct":{"key":"state"}},"right":"new"}},{"drop":null}]}},
`
	// install-runner-cache.sh --firewall: inserted first in the chain.
	hostInputCacheRule = `
{"rule":{"family":"inet","table":"platinum_filter","chain":"input","expr":[{"match":{"op":"==","left":{"meta":{"key":"iifname"}},"right":"pt-br0"}},{"match":{"op":"==","left":{"payload":{"protocol":"ip","field":"saddr"}},"right":{"prefix":{"addr":"10.42.0.0","len":16}}}},{"match":{"op":"==","left":{"payload":{"protocol":"tcp","field":"dport"}},"right":7470}},{"match":{"op":"in","left":{"ct":{"key":"state"}},"right":"new"}},{"accept":null}]}},
`
	guestInHead = `
{"rule":{"family":"inet","table":"platinum_filter","chain":"pt_guest_in","expr":[{"match":{"op":"!=","left":{"meta":{"key":"iifname"}},"right":"pt-*"}},{"accept":null}]}},
{"rule":{"family":"inet","table":"platinum_filter","chain":"pt_guest_in","expr":[{"match":{"op":"in","left":{"ct":{"key":"state"}},"right":["established","related"]}},{"accept":null}]}},
{"rule":{"family":"inet","table":"platinum_filter","chain":"pt_guest_in","expr":[{"match":{"op":"==","left":{"payload":{"protocol":"icmp","field":"type"}},"right":"echo-request"}},{"accept":null}]}},
{"rule":{"family":"inet","table":"platinum_filter","chain":"pt_guest_in","expr":[{"match":{"op":"==","left":{"payload":{"protocol":"ip","field":"daddr"}},"right":"10.42.0.1"}},{"match":{"op":"==","left":{"payload":{"protocol":"tcp","field":"dport"}},"right":18050}},{"match":{"op":"in","left":{"ct":{"key":"status"}},"right":"dnat"}},{"accept":null}]}},
{"rule":{"family":"inet","table":"platinum_filter","chain":"pt_guest_in","expr":[{"match":{"op":"==","left":{"payload":{"protocol":"ip","field":"daddr"}},"right":"10.42.0.1"}},{"match":{"op":"==","left":{"meta":{"key":"l4proto"}},"right":{"set":["tcp","udp"]}}},{"match":{"op":"==","left":{"payload":{"protocol":"th","field":"dport"}},"right":18053}},{"match":{"op":"in","left":{"ct":{"key":"status"}},"right":"dnat"}},{"accept":null}]}},
{"rule":{"family":"inet","table":"platinum_filter","chain":"pt_guest_in","expr":[{"match":{"op":"!=","left":{"payload":{"protocol":"ip","field":"daddr"}},"right":{"set":[{"prefix":{"addr":"10.0.0.0","len":8}},{"prefix":{"addr":"100.64.0.0","len":10}},{"prefix":{"addr":"127.0.0.0","len":8}}]}}},{"match":{"op":"==","left":{"payload":{"protocol":"tcp","field":"dport"}},"right":{"set":[80,443,{"range":[20000,29999]}]}}},{"accept":null}]}},
`
	// PT_GUEST_HOST_TCP_PORTS=7470,5000
	guestInExtra = `
{"rule":{"family":"inet","table":"platinum_filter","chain":"pt_guest_in","expr":[{"match":{"op":"==","left":{"payload":{"protocol":"tcp","field":"dport"}},"right":{"set":[5000,7470]}}},{"accept":null}]}},
`
	guestInDrop = `
{"rule":{"family":"inet","table":"platinum_filter","chain":"pt_guest_in","expr":[{"counter":"c_guest_in"},{"drop":null}]}},
`
	guestInAudit = `
{"rule":{"family":"inet","table":"platinum_filter","chain":"pt_guest_in","expr":[{"counter":"c_guest_in"}]}},
`
	buildIn = `
{"rule":{"family":"inet","table":"platinum_filter","chain":"pt_build_in","expr":[{"match":{"op":"==","left":{"&":[{"ct":{"key":"mark"}},536870912]},"right":536870912}},{"accept":null}]}},
{"rule":{"family":"inet","table":"platinum_filter","chain":"pt_build_in","expr":[{"match":{"op":"==","left":{"&":[{"ct":{"key":"mark"}},268435456]},"right":268435456}},{"counter":"c_build_egr"},{"drop":null}]}},
`
	ipFilter = `
{"rule":{"family":"ip","table":"filter","chain":"INPUT","expr":[{"counter":{"packets":1,"bytes":1}},{"jump":{"target":"ts-input"}}]}},
{"rule":{"family":"ip","table":"filter","chain":"ts-input","expr":[{"match":{"op":"==","left":{"meta":{"key":"iifname"}},"right":"tailscale0"}},{"accept":null}]}},
{"rule":{"family":"ip","table":"filter","chain":"ts-input","expr":[{"match":{"op":"==","left":{"payload":{"protocol":"udp","field":"dport"}},"right":41641}},{"accept":null}]}},
{"rule":{"family":"ip","table":"filter","chain":"ts-input","expr":[{"match":{"op":"==","left":{"payload":{"protocol":"ip","field":"saddr"}},"right":{"prefix":{"addr":"100.115.92.0","len":23}}}},{"match":{"op":"!=","left":{"meta":{"key":"iifname"}},"right":"tailscale0"}},{"return":null}]}},
{"rule":{"family":"ip","table":"filter","chain":"ts-input","expr":[{"match":{"op":"==","left":{"payload":{"protocol":"ip","field":"saddr"}},"right":{"prefix":{"addr":"100.64.0.0","len":10}}}},{"match":{"op":"!=","left":{"meta":{"key":"iifname"}},"right":"tailscale0"}},{"drop":null}]}},
{"rule":{"family":"ip6","table":"filter","chain":"INPUT","expr":[{"drop":null}]}},
`
)

func ruleset(parts ...string) []byte {
	body := `{"metainfo":{"version":"1.0.9","json_schema_version":1}},` + chains + strings.Join(parts, "")
	return []byte(`{"nftables":[` + strings.TrimSuffix(strings.TrimSpace(body), ",") + `]}`)
}

// Every Platinum-managed chain open to the cache, as install-runner-cache.sh
// leaves a host: the relay is allowed.
func TestFirewallAdmitsAnInstalledHost(t *testing.T) {
	rs := ruleset(vsockRPC, hostInputCacheRule, hostInputHead, hostInputDrop, guestInHead, guestInExtra, guestInDrop, buildIn, ipFilter)
	ok, why, err := FirewallAdmits(rs, probe)
	if err != nil || !ok {
		t.Fatalf("installed host: ok=%v why=%q err=%v, want admitted", ok, why, err)
	}
}

// The review's case: pt_guest_in offers the cache port, but the host's own
// input chain, independent of it, still drops new guest connections to it.
// The bridge path is closed, so the relay must be too.
func TestFirewallIndependentHostChainDeniesTheRelay(t *testing.T) {
	rs := ruleset(vsockRPC, hostInputHead, hostInputDrop, guestInHead, guestInExtra, guestInDrop, buildIn, ipFilter)
	ok, why, err := FirewallAdmits(rs, probe)
	if err != nil {
		t.Fatal(err)
	}
	if ok || !strings.Contains(why, "inet platinum_filter input ") {
		t.Fatalf("host input chain without the cache rule: ok=%v why=%q, want denied by inet platinum_filter input", ok, why)
	}
}

func TestFirewallDenials(t *testing.T) {
	opDropsCache := `
{"rule":{"family":"ip","table":"filter","chain":"INPUT","expr":[{"match":{"op":"==","left":{"meta":{"key":"iifname"}},"right":"pt-br0"}},{"match":{"op":"==","left":{"payload":{"protocol":"tcp","field":"dport"}},"right":{"set":[7470]}}},{"xt":{"type":"target","name":"REJECT"}}]}},
`
	opPolicyDrop := `
{"chain":{"family":"ip","table":"ops","name":"in","hook":"input","prio":5,"policy":"drop","type":"filter"}},
{"rule":{"family":"ip","table":"ops","chain":"in","expr":[{"match":{"op":"==","left":{"payload":{"protocol":"tcp","field":"dport"}},"right":22}},{"accept":null}]}},
{"rule":{"family":"ip","table":"ops","chain":"in","expr":[{"xt":{"type":"match","name":"conntrack"}},{"accept":null}]}},
`
	unknownDrop := `
{"chain":{"family":"inet","table":"ops","name":"in","hook":"input","prio":5,"policy":"accept","type":"filter"}},
{"rule":{"family":"inet","table":"ops","chain":"in","expr":[{"match":{"op":"==","left":{"fib":{"flags":["daddr"],"result":"type"}},"right":"local"}},{"drop":null}]}},
`
	namedSetDrop := `
{"chain":{"family":"inet","table":"ops","name":"in","hook":"input","prio":5,"policy":"accept","type":"filter"}},
{"rule":{"family":"inet","table":"ops","chain":"in","expr":[{"match":{"op":"==","left":{"payload":{"protocol":"ip","field":"saddr"}},"right":"@blocked"}},{"drop":null}]}},
`
	missingJump := `
{"chain":{"family":"inet","table":"ops","name":"in","hook":"input","prio":5,"policy":"accept","type":"filter"}},
{"rule":{"family":"inet","table":"ops","chain":"in","expr":[{"jump":{"target":"gone"}}]}},
`
	for _, c := range []struct {
		name, why string
		rs        []byte
	}{
		{"nothing opened (the rig's jang today)", "pt_guest_in", ruleset(vsockRPC, hostInputHead, hostInputDrop, guestInHead, guestInDrop, buildIn, ipFilter)},
		{"pt_guest_in closed, host chain open", "pt_guest_in", ruleset(vsockRPC, hostInputCacheRule, hostInputHead, hostInputDrop, guestInHead, guestInDrop, buildIn, ipFilter)},
		{"operator rejects the port in ip filter", "ip filter INPUT", ruleset(vsockRPC, hostInputCacheRule, hostInputHead, hostInputDrop, guestInHead, guestInExtra, guestInDrop, buildIn, opDropsCache, ipFilter)},
		{"operator chain with policy drop", "ip ops in", ruleset(vsockRPC, hostInputCacheRule, hostInputHead, hostInputDrop, guestInHead, guestInExtra, guestInDrop, opPolicyDrop)},
		{"a drop behind an expression not modelled", "inet ops in", ruleset(hostInputCacheRule, guestInExtra, unknownDrop)},
		{"a drop behind a named set", "inet ops in", ruleset(hostInputCacheRule, guestInExtra, namedSetDrop)},
		{"a jump to a missing chain", "inet ops in", ruleset(hostInputCacheRule, guestInExtra, missingJump)},
	} {
		ok, why, err := FirewallAdmits(c.rs, probe)
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if ok || !strings.Contains(why, c.why) {
			t.Errorf("%s: ok=%v why=%q, want denied by %q", c.name, ok, why, c.why)
		}
	}
}

func TestFirewallAdmits(t *testing.T) {
	maybeAccept := `
{"chain":{"family":"inet","table":"ops","name":"in","hook":"input","prio":5,"policy":"accept","type":"filter"}},
{"rule":{"family":"inet","table":"ops","chain":"in","expr":[{"match":{"op":"==","left":{"fib":{"flags":["daddr"],"result":"type"}},"right":"local"}},{"accept":null}]}},
{"rule":{"family":"inet","table":"ops","chain":"in","expr":[{"match":{"op":"==","left":{"payload":{"protocol":"udp","field":"dport"}},"right":7470}},{"drop":null}]}},
{"rule":{"family":"inet","table":"ops","chain":"in","expr":[{"match":{"op":"!=","left":{"payload":{"protocol":"ip6","field":"saddr"}},"right":"::1"}},{"drop":null}]}},
`
	otherPortDrop := `
{"chain":{"family":"inet","table":"ops","name":"in","hook":"input","prio":5,"policy":"accept","type":"filter"}},
{"rule":{"family":"inet","table":"ops","chain":"in","expr":[{"match":{"op":"==","left":{"meta":{"key":"iifname"}},"right":"pt-br0"}},{"match":{"op":"==","left":{"payload":{"protocol":"tcp","field":"dport"}},"right":{"range":[8000,9000]}}},{"drop":null}]}},
{"rule":{"family":"inet","table":"ops","chain":"in","expr":[{"match":{"op":"==","left":{"payload":{"protocol":"ip","field":"saddr"}},"right":{"prefix":{"addr":"10.43.0.0","len":16}}}},{"drop":null}]}},
{"rule":{"family":"inet","table":"ops","chain":"in","expr":[{"match":{"op":"==","left":{"meta":{"key":"mark"}},"right":7}},{"drop":null}]}},
{"rule":{"family":"inet","table":"ops","chain":"in","expr":[{"match":{"op":"==","left":{"meta":{"key":"nfproto"}},"right":"ipv6"}},{"drop":null}]}},
`
	for _, c := range []struct {
		name string
		rs   []byte
	}{
		{"no input hook at all", []byte(`{"nftables":[{"metainfo":{"version":"1.0.9"}}]}`)},
		{"pt_guest_in in audit mode", ruleset(vsockRPC, hostInputCacheRule, hostInputHead, hostInputDrop, guestInHead, guestInAudit, buildIn, ipFilter)},
		{"no host input chain, pt_guest_in open", ruleset(guestInHead, guestInExtra, guestInDrop, buildIn)},
		{"drops on other ports, sources, marks and families", ruleset(hostInputCacheRule, guestInExtra, otherPortDrop)},
		{"udp and ip6 drops behind a rule that may accept", ruleset(hostInputCacheRule, guestInExtra, maybeAccept)},
	} {
		ok, why, err := FirewallAdmits(c.rs, probe)
		if err != nil || !ok {
			t.Errorf("%s: ok=%v why=%q err=%v, want admitted", c.name, ok, why, err)
		}
	}
	// A rule that may accept is not trusted to: the chain's later drop of new
	// connections still denies.
	fibAccept := `
{"rule":{"family":"inet","table":"platinum_filter","chain":"input","expr":[{"match":{"op":"==","left":{"fib":{"flags":["daddr"],"result":"type"}},"right":"local"}},{"accept":null}]}},
`
	if ok, _, _ := FirewallAdmits(ruleset(hostInputHead, fibAccept, hostInputDrop, guestInExtra), probe); ok {
		t.Error("a rule that may accept was trusted ahead of a certain drop")
	}
}

func TestFirewallBadRuleset(t *testing.T) {
	for _, raw := range []string{``, `nope`, `{}`, `{"nftables":`} {
		if ok, _, err := FirewallAdmits([]byte(raw), probe); ok || err == nil {
			t.Errorf("%q: ok=%v err=%v, want an error", raw, ok, err)
		}
	}
}
