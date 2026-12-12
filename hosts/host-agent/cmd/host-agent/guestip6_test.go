package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

// pt_xtenant with guest IPv6 ON via eno1, verbatim from nft v1.0.9 (applied in
// a scratch netns on a dev host, 2026-10-08).
const filterOnJSON = `{"nftables":[
 {"table":{"family":"inet","name":"platinum_filter"}},
 {"set":{"family":"inet","name":"peer_ips","table":"platinum_filter","type":["ipv4_addr","ipv4_addr"]}},
 {"chain":{"family":"inet","name":"pt_xtenant","table":"platinum_filter","type":"filter","hook":"forward","prio":-20}},
 {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","expr":[{"match":{"op":"==","left":{"concat":[{"payload":{"protocol":"ip","field":"saddr"}},{"payload":{"protocol":"ip","field":"daddr"}}]},"right":"@peer_ips"}},{"counter":"c_peer_routed"},{"accept":null}]}},
 {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","comment":"pt-ip6 91e37ba0","expr":[{"match":{"op":"==","left":{"meta":{"key":"iifname"}},"right":"pt-br0"}},{"match":{"op":"!=","left":{"payload":{"protocol":"ip6","field":"saddr"}},"right":{"prefix":{"addr":"fd11:17ec:184c::","len":64}}}},{"counter":"c_ip6_fwd"},{"drop":null}]}},
 {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","comment":"pt-ip6 91e37ba0","expr":[{"match":{"op":"==","left":{"meta":{"key":"nfproto"}},"right":"ipv6"}},{"match":{"op":"==","left":{"meta":{"key":"iifname"}},"right":"pt-br0"}},{"match":{"op":"!=","left":{"meta":{"key":"oifname"}},"right":"eno1"}},{"counter":"c_ip6_fwd"},{"reject":{"type":"icmpv6","expr":"admin-prohibited"}}]}},
 {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","comment":"pt-ip6 91e37ba0","expr":[{"match":{"op":"==","left":{"meta":{"key":"iifname"}},"right":"pt-br0"}},{"match":{"op":"!=","left":{"payload":{"protocol":"ip6","field":"daddr"}},"right":{"prefix":{"addr":"2000::","len":3}}}},{"counter":"c_ip6_fwd"},{"reject":{"type":"icmpv6","expr":"admin-prohibited"}}]}},
 {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","comment":"pt-ip6 91e37ba0","expr":[{"match":{"op":"==","left":{"meta":{"key":"iifname"}},"right":"pt-br0"}},{"match":{"op":"==","left":{"payload":{"protocol":"ip6","field":"daddr"}},"right":{"prefix":{"addr":"2002::","len":16}}}},{"counter":"c_ip6_fwd"},{"reject":{"type":"icmpv6","expr":"admin-prohibited"}}]}},
 {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","comment":"pt-ip6 91e37ba0","expr":[{"match":{"op":"==","left":{"meta":{"key":"oifname"}},"right":"pt-br0"}},{"match":{"op":"!=","left":{"payload":{"protocol":"ip6","field":"daddr"}},"right":{"prefix":{"addr":"fd11:17ec:184c::","len":64}}}},{"counter":"c_ip6_fwd"},{"drop":null}]}},
 {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","comment":"pt-ip6 91e37ba0","expr":[{"match":{"op":"==","left":{"meta":{"key":"nfproto"}},"right":"ipv6"}},{"match":{"op":"==","left":{"meta":{"key":"oifname"}},"right":"pt-br0"}},{"match":{"op":"!=","left":{"ct":{"key":"state"}},"right":{"set":["established","related"]}}},{"counter":"c_ip6_fwd"},{"drop":null}]}},
 {"rule":{"family":"inet","table":"platinum_filter","chain":"pt_xtenant","expr":[{"counter":"c_xtenant_routed"},{"drop":null}]}}
]}`

// table ip6 pt_nat6 for eno1, verbatim.
const nat6JSON = `{"nftables":[
 {"table":{"family":"ip6","name":"pt_nat6","handle":1}},
 {"chain":{"family":"ip6","table":"pt_nat6","name":"postrouting","handle":1,"type":"nat","hook":"postrouting","prio":100,"policy":"accept"}},
 {"rule":{"family":"ip6","table":"pt_nat6","chain":"postrouting","handle":3,"comment":"pt-ip6 f8360321","expr":[{"match":{"op":"==","left":{"meta":{"key":"oifname"}},"right":"eno1"}},{"match":{"op":"==","left":{"payload":{"protocol":"ip6","field":"saddr"}},"right":{"prefix":{"addr":"fd11:17ec:184c::","len":64}}}},{"counter":{"packets":0,"bytes":0}},{"masquerade":null}]}}]}`

// ip6Host turns guest IPv6 on for one test: forwarding=1, an IPv6 default
// route out eno1, a bridge with only a link-local address, and every recovered
// policy re-applied. Readbacks follow whatever script was applied.
func ip6Host(t *testing.T, r *nftRecorder) {
	t.Helper()
	fwd := filepath.Join(t.TempDir(), "forwarding")
	if err := os.WriteFile(fwd, []byte("1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	oldFwd := ip6ForwardingPath
	ip6ForwardingPath = fwd
	detectIP6Uplink = func() (string, string) { return "eno1", "" }
	runIP = func(args ...string) ([]byte, error) {
		r.ipCmds = append(r.ipCmds, strings.Join(args, " "))
		if strings.Join(args, " ") == "-6 -j addr show dev pt-br0" {
			return []byte(`[{"ifname":"pt-br0","addr_info":[{"family":"inet6","local":"fe80::1","prefixlen":64}]}]`), nil
		}
		return nil, nil
	}
	old := egressRecovered.Load()
	egressRecovered.Store(true)
	runNftScript = func(script string) ([]byte, error) {
		r.scripts = append(r.scripts, script)
		switch {
		case strings.Contains(script, "add table ip6 pt_nat6"):
			r.tables["ip6 pt_nat6"] = nat6JSON
		case strings.Contains(script, "add table inet platinum_filter") && strings.Contains(script, `oifname != "eno1"`):
			r.tables["inet platinum_filter"] = filterOnJSON
		case strings.Contains(script, "add table inet platinum_filter"):
			r.tables["inet platinum_filter"] = filterTableJSON
		case strings.Contains(script, "add table bridge pt_l2_v1"):
			r.tables["bridge pt_l2_v1"] = bridgeTableJSON
		}
		return nil, nil
	}
	t.Cleanup(func() {
		ip6ForwardingPath = oldFwd
		egressRecovered.Store(old)
		setGuestIP6Status(guestIP6Status{})
	})
}

func TestGuestIP6TurnsOnWithTheMasqueradeFirst(t *testing.T) {
	r := newRecorder()
	r.install(t)
	ip6Host(t, r)
	r.tables["bridge pt_l2_v1"] = bridgeTableJSON
	r.tables["inet platinum_filter"] = filterTableJSON
	if err := ensureL2Isolation(); err != nil {
		t.Fatalf("ensureL2Isolation: %v", err)
	}
	if len(r.scripts) != 2 || !strings.Contains(r.scripts[0], "add table ip6 pt_nat6") || !strings.Contains(r.scripts[1], `oifname != "eno1"`) {
		t.Fatalf("want the masquerade, THEN the ON gate; got %d scripts:\n%s", len(r.scripts), r.allScripts())
	}
	if s := guestIP6Snapshot(); !s.On || s.Uplink != "eno1" {
		t.Fatalf("status = %+v, want ON via eno1", s)
	}
	if !strings.Contains(strings.Join(r.ipCmds, "|"), "-6 addr replace fd11:17ec:184c::1/64 dev pt-br0 nodad") {
		t.Fatalf("the bridge must get the guests' gateway, ip cmds: %v", r.ipCmds)
	}
	// Steady state: read-only.
	r.scripts, r.cmds = nil, nil
	if err := ensureL2Isolation(); err != nil || len(r.scripts) != 0 || len(r.cmds) != 0 {
		t.Fatalf("an ON host must not re-apply every 30s: err=%v scripts=%v cmds=%v", err, r.scripts, r.cmds)
	}
}

// After a restart, the per-sandbox IPv6 refusal of a policy sandbox is only
// certain once its policy has been re-applied. Until then: OFF, unless the
// kernel already holds ON (an IPv6-aware agent programmed it).
func TestGuestIP6WaitsForEgressRecovery(t *testing.T) {
	r := newRecorder()
	r.install(t)
	ip6Host(t, r)
	egressRecovered.Store(false)
	r.tables["bridge pt_l2_v1"] = bridgeTableJSON
	r.tables["inet platinum_filter"] = ip6GateFilterJSON
	if err := ensureL2Isolation(); err != nil {
		t.Fatal(err)
	}
	if s := guestIP6Snapshot(); s.On || !strings.Contains(s.Reason, "egress policies") {
		t.Fatalf("status = %+v, want OFF until policies are back", s)
	}
	if strings.Contains(r.allScripts(), "pt_nat6") || strings.Contains(r.allScripts(), `oifname != "eno1"`) {
		t.Fatalf("nothing of ON may be programmed yet:\n%s", r.allScripts())
	}
	// The same restart over a host that is ALREADY on: stay on, touch nothing.
	r2 := newRecorder()
	r2.install(t)
	ip6Host(t, r2)
	egressRecovered.Store(false)
	r2.tables["bridge pt_l2_v1"] = bridgeTableJSON
	r2.tables["inet platinum_filter"] = filterOnJSON
	r2.tables["ip6 pt_nat6"] = nat6JSON
	if err := ensureL2Isolation(); err != nil {
		t.Fatal(err)
	}
	if s := guestIP6Snapshot(); !s.On || len(r2.scripts) != 0 {
		t.Fatalf("an agent restart must not flap a host that is already ON: %+v scripts=%v", s, r2.scripts)
	}
}

func TestGuestIP6KillSwitch(t *testing.T) {
	r := newRecorder()
	r.install(t)
	ip6Host(t, r)
	t.Setenv("PT_GUEST_IPV6", "0")
	r.tables["bridge pt_l2_v1"] = bridgeTableJSON
	r.tables["inet platinum_filter"] = filterOnJSON
	r.tables["ip6 pt_nat6"] = nat6JSON
	runIP = func(args ...string) ([]byte, error) {
		r.ipCmds = append(r.ipCmds, strings.Join(args, " "))
		if strings.Join(args, " ") == "-6 -j addr show dev pt-br0" {
			return []byte(`[{"addr_info":[{"local":"fd11:17ec:184c::1","prefixlen":64}]}]`), nil
		}
		return nil, nil
	}
	if err := ensureL2Isolation(); err != nil {
		t.Fatal(err)
	}
	if s := guestIP6Snapshot(); s.On || !strings.Contains(s.Reason, "PT_GUEST_IPV6") {
		t.Fatalf("status = %+v, want OFF by the kill switch", s)
	}
	if len(r.scripts) != 1 || !strings.Contains(r.scripts[0], `meta nfproto ipv6 oifname "pt-br0" counter name c_ip6_fwd drop`) {
		t.Fatalf("want one L3 apply back to OFF, got:\n%s", r.allScripts())
	}
	if !strings.Contains(strings.Join(r.cmds, "|"), "delete table ip6 pt_nat6") {
		t.Fatalf("the masquerade must go, cmds=%v", r.cmds)
	}
	if !strings.Contains(strings.Join(r.ipCmds, "|"), "-6 addr del fd11:17ec:184c::1/64 dev pt-br0") {
		t.Fatalf("the kill switch removes the gateway too, ip cmds=%v", r.ipCmds)
	}
}

func TestGuestIP6NeedsForwarding(t *testing.T) {
	r := newRecorder()
	r.install(t)
	ip6Host(t, r)
	if err := os.WriteFile(ip6ForwardingPath, []byte("0\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	r.tables["bridge pt_l2_v1"] = bridgeTableJSON
	r.tables["inet platinum_filter"] = filterTableJSON
	if err := ensureL2Isolation(); err != nil {
		t.Fatal(err)
	}
	if s := guestIP6Snapshot(); s.On || !strings.Contains(s.Reason, "forwarding") {
		t.Fatalf("status = %+v, want OFF without forwarding", s)
	}
}

// The default route is learned from router advertisements with a lifetime of
// seconds; one missed refresh must not flap every guest's IPv6.
func TestGuestIP6UplinkIsSticky(t *testing.T) {
	r := newRecorder()
	r.install(t)
	ip6Host(t, r)
	r.tables["bridge pt_l2_v1"] = bridgeTableJSON
	r.tables["inet platinum_filter"] = filterTableJSON
	if err := ensureL2Isolation(); err != nil || !guestIP6Snapshot().On {
		t.Fatalf("setup: err=%v status=%+v", err, guestIP6Snapshot())
	}
	detectIP6Uplink = func() (string, string) { return "", "no IPv6 default route" }
	r.scripts = nil
	if err := ensureL2Isolation(); err != nil {
		t.Fatal(err)
	}
	if s := guestIP6Snapshot(); !s.On || s.Uplink != "eno1" || len(r.scripts) != 0 {
		t.Fatalf("a vanished route must not switch a running host OFF: %+v scripts=%v", s, r.scripts)
	}
}

// IPv6 must never cost a host its schedulability: a masquerade that will not
// install lands on OFF, which is what every host ran before.
func TestGuestIP6FallsBackToOffWhenTheMasqueradeFails(t *testing.T) {
	r := newRecorder()
	r.install(t)
	ip6Host(t, r)
	r.tables["bridge pt_l2_v1"] = bridgeTableJSON
	r.tables["inet platinum_filter"] = ip6GateFilterJSON
	inner := runNftScript
	runNftScript = func(script string) ([]byte, error) {
		if strings.Contains(script, "pt_nat6") {
			r.scripts = append(r.scripts, script)
			return []byte("Error: masquerade unsupported"), fmt.Errorf("exit status 1")
		}
		return inner(script)
	}
	if err := ensureL2Isolation(); err != nil {
		t.Fatalf("a failed masquerade must not fail the gate: %v", err)
	}
	if s := guestIP6Snapshot(); s.On || !strings.Contains(s.Reason, "masquerade") {
		t.Fatalf("status = %+v, want OFF", s)
	}
	if strings.Contains(r.allScripts(), `oifname != "eno1"`) {
		t.Fatalf("the ON gate must not be installed without its masquerade:\n%s", r.allScripts())
	}
}

// And a host whose ON gate will not install falls back to OFF before it
// reports itself unschedulable.
func TestGuestIP6FallsBackToOffWhenTheGateFails(t *testing.T) {
	r := newRecorder()
	r.install(t)
	ip6Host(t, r)
	r.tables["bridge pt_l2_v1"] = bridgeTableJSON
	r.tables["inet platinum_filter"] = ip6GateFilterJSON
	inner := runNftScript
	runNftScript = func(script string) ([]byte, error) {
		if strings.Contains(script, `oifname != "eno1"`) {
			r.scripts = append(r.scripts, script)
			return []byte("Error: reject unsupported"), fmt.Errorf("exit status 1")
		}
		return inner(script)
	}
	if err := ensureL2Isolation(); err != nil {
		t.Fatalf("a failed ON gate must fall back, not fail the host: %v", err)
	}
	if s := guestIP6Snapshot(); s.On {
		t.Fatalf("status = %+v, want OFF", s)
	}
	if l2iso.VerifyL3(listTable("inet", l2iso.FilterTable), l2iso.IP6Egress{}) != nil {
		t.Fatal("the host must end on the OFF ruleset")
	}
}

// The #1490 chain every prod host runs today converges in one L3 apply and
// nothing else.
func TestEnsureL2IsolationRetagsThe1490Gate(t *testing.T) {
	r := newRecorder()
	r.install(t)
	r.tables["bridge pt_l2_v1"] = bridgeTableJSON
	r.tables["inet platinum_filter"] = ip6GateFilterJSON
	runNftScript = func(script string) ([]byte, error) {
		r.scripts = append(r.scripts, script)
		r.tables["inet platinum_filter"] = filterTableJSON
		return nil, nil
	}
	if err := ensureL2Isolation(); err != nil {
		t.Fatal(err)
	}
	if len(r.scripts) != 1 || len(r.cmds) != 0 {
		t.Fatalf("want exactly one L3 apply and nothing else: scripts=%d cmds=%v", len(r.scripts), r.cmds)
	}
}

func TestGuestIP6ForBootsAndClones(t *testing.T) {
	setGuestIP6Status(guestIP6Status{On: true, Uplink: "eno1"})
	t.Cleanup(func() { setGuestIP6Status(guestIP6Status{}) })

	if got := guestIP6Cmdline("10.42.1.5", false); got != " pt_ip6=fd11:17ec:184c::a2a:105/64 pt_gw6=fd11:17ec:184c::1" {
		t.Fatalf("cmdline = %q", got)
	}
	if got := guestIP6Cmdline("10.42.1.5", true); got != "" {
		t.Fatalf("a sandbox with an egress policy gets no IPv6, got %q", got)
	}
	req := withGuestIP6(map[string]any{"op": "reconfigure_net"}, "10.42.1.5", false)
	if req["ip6"] != "fd11:17ec:184c::a2a:105/64" || req["gateway6"] != "fd11:17ec:184c::1" || req["clear_ip6"] != nil {
		t.Fatalf("clone request = %v", req)
	}
	// A clone of a template that booted with IPv6 must drop the template's
	// address when it gets none of its own.
	if req := withGuestIP6(map[string]any{}, "10.42.1.5", true); req["clear_ip6"] != true || req["ip6"] != nil {
		t.Fatalf("policy clone request = %v", req)
	}
	setGuestIP6Status(guestIP6Status{Reason: "no IPv6 default route"})
	if got := guestIP6Cmdline("10.42.1.5", false); got != "" {
		t.Fatalf("OFF host must not hand out IPv6, got %q", got)
	}
	if req := withGuestIP6(map[string]any{}, "10.42.1.5", false); req["clear_ip6"] != true {
		t.Fatalf("OFF clone request = %v", req)
	}
	// Recovery reads the IPv4 address back by its "pt_ip=" prefix.
	if strings.Contains(guestIP6Cmdline("10.42.1.5", false), "pt_ip=") {
		t.Fatal("an IPv6 token must never look like the IPv4 one")
	}
}

// Clearing a policy sends an OPEN one; it must not cost the sandbox IPv6.
func TestEgressRefusesIP6OnlyForRestrictivePolicies(t *testing.T) {
	if egressRefusesIP6(nil) {
		t.Fatal("no policy, no refusal")
	}
	open := egresspolicy.Wire{V: 2, Mode: "allow"}
	if egressRefusesIP6(&open) {
		t.Fatal("an open policy (unrestrictedNetworkPolicy, or a cleared one) must keep IPv6")
	}
	for name, w := range map[string]egresspolicy.Wire{
		"deny one":       {V: 2, Mode: "allow", Deny: []string{"8.8.8.8/32"}},
		"default deny":   {V: 2, Mode: "deny", Deny: []string{"0.0.0.0/0"}},
		"allow list":     {V: 2, Mode: "deny", Allow: []string{"1.1.1.1/32"}, Deny: []string{"0.0.0.0/0"}},
		"domains":        {V: 2, Deny: []string{"0.0.0.0/0"}, Domains: []string{"example.com"}, Proxy: true},
		"v1 deny-all":    {V: 1, Mode: "deny", CIDRs: []string{"0.0.0.0/0"}},
		"does not parse": {V: 2, Deny: []string{"not a cidr"}},
	} {
		w := w
		if !egressRefusesIP6(&w) {
			t.Fatalf("%s: a restrictive policy must refuse IPv6", name)
		}
	}
}

func TestAntispoofSeedsTheDerivedIPv6(t *testing.T) {
	r := newRecorder()
	r.install(t)
	r.tables["bridge pt_l2_v1"] = bridgeTableJSON
	setBrif(t, "pt-tap-1")
	setVMs(t, &vmEntry{tapName: "pt-tap-1", ip: "10.42.0.5", mac: "02:42:00:00:00:05"})
	ensureAntispoof()
	if !strings.Contains(strings.Join(r.cmds, "|"), `add element bridge pt_l2_v1 tap_ip6 { "pt-tap-1" . fd11:17ec:184c::a2a:5 }`) {
		t.Fatalf("tap_ip6 not seeded: %v", r.cmds)
	}
}

// An IPv6 binding that will not apply costs that guest IPv6, never every
// guest its IPv4 anti-spoof.
func TestIP6BindFailureDoesNotDisarm(t *testing.T) {
	r := newRecorder()
	r.install(t)
	r.tables["bridge pt_l2_v1"] = bridgeTableJSON
	setBrif(t, "pt-tap-1")
	setVMs(t, &vmEntry{tapName: "pt-tap-1", ip: "10.42.0.5", mac: "02:42:00:00:00:05"})
	r.nextErr[`add element bridge pt_l2_v1 tap_ip6 { "pt-tap-1" . fd11:17ec:184c::a2a:5 }`] = fmt.Errorf("exit status 1")
	l2Mu.Lock()
	covered, _, err := reconcileL2Sets()
	l2Mu.Unlock()
	if err != nil || !covered {
		t.Fatalf("covered=%v err=%v, want covered", covered, err)
	}
}

func TestStageAndReleaseBindTheDerivedIPv6(t *testing.T) {
	r := newRecorder()
	r.install(t)
	stageTapBindings("pt-tap-9", l2iso.Binding{IP: "10.42.3.9", MAC: "02:42:00:00:03:09"})
	if !strings.Contains(r.everything(), `add element bridge pt_l2_v1 tap_ip6 { "pt-tap-9" . fd11:17ec:184c::a2a:309 }`) {
		t.Fatalf("stage must bind the derived IPv6: %v %v", r.cmds, r.scripts)
	}
	r.scripts = nil
	r.cmds = nil
	r.tables["bridge pt_l2_v1"] = `{"nftables":[
	 {"set":{"family":"bridge","name":"tap_ip6","table":"pt_l2_v1","type":["ifname","ipv6_addr"],
	   "elem":[{"concat":["pt-tap-9","fd11:17ec:184c::a2a:309"]},{"concat":["pt-tap-8","fd11:17ec:184c::a2a:308"]}]}}]}`
	releaseTapBindings("pt-tap-9")
	joined := r.everything()
	if !strings.Contains(joined, `delete element bridge pt_l2_v1 tap_ip6 { "pt-tap-9" . fd11:17ec:184c::a2a:309 }`) || strings.Contains(joined, "pt-tap-8") {
		t.Fatalf("release must drop exactly this TAP's IPv6 binding: %v", r.cmds)
	}
}

// ---------------------------------------------------------------------------
// source fences: the call sites that need a guest to exercise
// ---------------------------------------------------------------------------

func TestGuestIP6WiringFences(t *testing.T) {
	mainSrc := srcOf(t, "main.go")
	if !strings.Contains(mainSrc, "netCmdline += guestIP6Cmdline(ip, egressRefusesIP6(egress))") {
		t.Fatal("a cold boot must get its IPv6 tokens, and none with a restrictive egress policy")
	}
	if !strings.Contains(mainSrc, `body["guestIPv6"] = guestIP6Snapshot()`) {
		t.Fatal("the heartbeat must say whether this host gives guests IPv6")
	}
	rec := strings.Index(mainSrc, "recoverEgressPolicies()\n")
	again := strings.Index(mainSrc, "if err := ensureL2Isolation(); err != nil {\n\t\tlog.Printf(\"[host-agent] WARN l2iso after egress recovery")
	if rec < 0 || again < rec {
		t.Fatal("the routed layer must be re-run right after egress recovery so guest IPv6 turns on promptly")
	}
	snap := srcOf(t, "snapshot.go")
	if n := strings.Count(snap, `"op": "reconfigure_net"`); n != strings.Count(snap, "withGuestIP6(map[string]any{") || n != 3 {
		t.Fatalf("every reconfigure_net request (%d) must carry its IPv6 half via withGuestIP6", n)
	}
	if strings.Contains(snap, "egress != nil)") || strings.Contains(snap, "egress != nil,") {
		t.Fatal("snapshot.go must decide IPv6 by egressRefusesIP6, not by the mere presence of a policy")
	}
	eg := srcOf(t, "egress.go")
	if !strings.Contains(eg, "if !pol.Unrestricted() {") {
		t.Fatal("the IPv6 refusal must be skipped only for an open policy")
	}
	refuse := strings.Index(eg, `"meta", "nfproto", "ipv6", "counter", "reject"`)
	filters := strings.Index(eg, "for _, r := range pol.FilterRulesLogged(")
	if refuse < 0 || filters < 0 || refuse > filters {
		t.Fatal("a policy chain must refuse IPv6 before any of its (IPv4) rules")
	}
	if !strings.Contains(eg, `"ip6", "saddr", v6, "jump", chain`) {
		t.Fatal("a policy sandbox's IPv6 must be hooked into its chain")
	}
	if !strings.Contains(eg, "defer egressRecovered.Store(true)") {
		t.Fatal("recoverEgressPolicies must release the guest IPv6 wait")
	}
}

// A default route alone is not an uplink: a provider's router advertisement
// can carry no prefix, leaving the host with a route and only link-local
// addresses. Guest IPv6 masqueraded there hangs instead of failing.
func TestDetectIP6UplinkNeedsAGlobalAddress(t *testing.T) {
	oldIP := runIP
	t.Cleanup(func() { runIP = oldIP })
	route := `[{"dst":"default","gateway":"fe80::1","dev":"enp11s0","protocol":"ra"}]`
	cases := []struct {
		name, addrs, wantDev, wantWhy string
	}{
		{"global address", `[{"ifname":"enp11s0","addr_info":[{"family":"inet6","local":"2a01:4f8:1:2::5","prefixlen":64}]}]`, "enp11s0", ""},
		{"link-local only", `[]`, "", "IPv6 default route via enp11s0, but enp11s0 has no global IPv6 address"},
		{"ULA only", `[{"ifname":"enp11s0","addr_info":[{"family":"inet6","local":"fd00:1::5","prefixlen":64}]}]`, "", "IPv6 default route via enp11s0, but enp11s0 has no global IPv6 address"},
		{"tentative global", `[{"ifname":"enp11s0","addr_info":[{"family":"inet6","local":"2a01:4f8:1:2::5","prefixlen":64,"tentative":true}]}]`, "", "IPv6 default route via enp11s0, but enp11s0 has no global IPv6 address"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			runIP = func(args ...string) ([]byte, error) {
				switch strings.Join(args, " ") {
				case "-6 -j route show default":
					return []byte(route), nil
				case "-6 -j addr show dev enp11s0 scope global":
					return []byte(c.addrs), nil
				}
				return nil, fmt.Errorf("unexpected ip %v", args)
			}
			dev, why := detectIP6UplinkLive()
			if dev != c.wantDev || why != c.wantWhy {
				t.Fatalf("detectIP6UplinkLive() = %q, %q; want %q, %q", dev, why, c.wantDev, c.wantWhy)
			}
		})
	}
}
