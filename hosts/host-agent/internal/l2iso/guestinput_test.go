package l2iso

import (
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"
)

// The ports the agent passes in production (cmd/host-agent proxyPort,
// cellS3Port, and the default edge surface). Pinned here so the fixture is the
// ruleset a real host gets.
func prodGuestInput(mode Mode, extra ...string) GuestInput {
	edge, _ := ParsePortList("80,443," + DefaultDirectTCPRange)
	return GuestInput{Mode: mode, ProxyPort: 18050, CellS3Port: 18051, EdgeTCP: edge, ExtraTCP: extra}
}

// Golden fixture, fed to `nft --check -f` by CI (quality.yml nft-syntax) on a
// Linux runner: the only automated proof the kernel accepts this text.
func TestGuestInputDocumentMatchesFixture(t *testing.T) {
	got := GuestInputDocument(prodGuestInput(ModeEnforce, "5000", "7470"))
	path := filepath.Join("testdata", "guestinput.nft")
	if *updateFixture {
		if err := os.WriteFile(path, []byte(got), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if got != string(want) {
		t.Fatalf("testdata/guestinput.nft is stale; regenerate with -update\n--- got ---\n%s\n--- want ---\n%s", got, want)
	}
}

// With a mirror a build's VM reaches that one port at the gateway, and the rest of its
// host still not.
func TestGuestInputLetsBuildVMsToTheMirrorOnly(t *testing.T) {
	g := prodGuestInput(ModeEnforce, "5000", "7470")
	without := GuestInputRules(g)
	g.BuildVMMirrorPort = 5000
	with := GuestInputRules(g)
	want := []string{
		`ip saddr 10.42.0.128/25 ip daddr 10.42.0.1 tcp dport 5000 accept`,
		`ip saddr 10.42.0.128/25 counter name c_guest_in drop`,
	}
	if !reflect.DeepEqual(with[3:5], want) || !reflect.DeepEqual(slices.Delete(slices.Clone(with), 3, 4), without) {
		t.Errorf("with a mirror:\n%q\nwithout:\n%q", with, without)
	}
}

// The whole allowlist, in order. Every line here is a hole in the guest/host
// boundary, so adding one has to change this test on purpose.
func TestGuestInputRulesAreExactlyTheAllowlist(t *testing.T) {
	got := GuestInputRules(prodGuestInput(ModeEnforce))
	want := []string{
		`iifname != "pt-*" accept`,
		`ct state established,related accept`,
		`icmp type echo-request accept`,
		`ip saddr 10.42.0.128/25 counter name c_guest_in drop`,
		`icmpv6 type { echo-request, nd-router-solicit, nd-neighbor-solicit, nd-neighbor-advert, mld-listener-report, mld2-listener-report } accept`,
		`ip daddr 10.42.0.1 tcp dport 18050 ct status dnat accept`,
		`ip daddr 10.42.0.1 tcp dport 18051 accept`,
		`ip daddr != { 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16 } tcp dport { 80, 443, 20000-29999 } accept`,
		`ip6 daddr != { ::1, fc00::/7, fe80::/10 } tcp dport { 80, 443, 20000-29999 } accept`,
		`counter name c_guest_in drop`,
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("allowlist changed:\n got %q\nwant %q", got, want)
	}
}

// The drop is the LAST rule and the out-of-scope accept the FIRST: the chain
// policy is accept, so an allow after the drop would be dead code and a drop
// before the scope rule would cut the host off from the internet.
func TestGuestInputOrder(t *testing.T) {
	for _, m := range []Mode{ModeEnforce, ModeAudit} {
		rules := GuestInputRules(prodGuestInput(m, "7470"))
		if !strings.HasPrefix(rules[0], `iifname != "pt-*"`) {
			t.Fatalf("%s: first rule must scope the chain to guest interfaces, got %q", m, rules[0])
		}
		last := rules[len(rules)-1]
		if !strings.HasPrefix(last, "counter name "+CounterGuestInput) {
			t.Fatalf("%s: last rule must be the counted catch-all, got %q", m, last)
		}
		for _, r := range rules[:len(rules)-1] {
			if strings.HasPrefix(r, "ip saddr "+BuildVMNet4+" ") {
				continue // no sandbox has such an address
			}
			if strings.HasSuffix(r, " drop") {
				t.Fatalf("%s: a drop ahead of the allowlist end: %q", m, r)
			}
			if !strings.HasSuffix(r, " accept") {
				t.Fatalf("%s: every non-final rule is an allow, got %q", m, r)
			}
		}
	}
}

// Only the guest interfaces are in scope. If the scope rule ever matched the
// uplink, the drop would cut the host off from the internet.
func TestGuestInputScopesToGuestInterfacesOnly(t *testing.T) {
	r := GuestInputRules(prodGuestInput(ModeEnforce))[0]
	if r != `iifname != "`+TapPrefix+`" accept` || TapPrefix != "pt-*" {
		t.Fatalf("scope rule %q", r)
	}
}

func TestGuestInputAuditOnlyCounts(t *testing.T) {
	rules := GuestInputRules(prodGuestInput(ModeAudit))
	if last := rules[len(rules)-1]; last != "counter name c_guest_in" {
		t.Fatalf("audit must count without a verdict, got %q", last)
	}
	for _, r := range rules {
		if strings.Contains(r, "drop") {
			t.Fatalf("audit must drop nothing: %q", r)
		}
	}
}

// The egress proxy is reachable only through the REDIRECT: a guest dialling
// 10.42.0.1:18050 itself is not on the list.
func TestGuestInputProxyOnlyWhenRedirected(t *testing.T) {
	var found bool
	for _, r := range GuestInputRules(prodGuestInput(ModeEnforce)) {
		if strings.Contains(r, "18050") {
			found = true
			if !strings.Contains(r, "ct status dnat") || !strings.Contains(r, "ip daddr 10.42.0.1") {
				t.Fatalf("proxy rule must require the redirect and the gateway: %q", r)
			}
		}
	}
	if !found {
		t.Fatal("egress proxy port missing: every domain-policy sandbox would lose :80/:443")
	}
}

// The edge allowance must never cover an address the internet cannot reach:
// the gateway, the tailnet, a private VPC/LAN address, loopback, link-local.
// Those are exactly the addresses whose services are not public.
func TestGuestInputEdgeExcludesEveryNonPublicRange(t *testing.T) {
	var v4, v6 bool
	for _, r := range GuestInputRules(prodGuestInput(ModeEnforce)) {
		if !strings.Contains(r, "dport { 80, 443") {
			continue
		}
		switch {
		case strings.HasPrefix(r, "ip daddr != "+NonPublicNets4+" "):
			v4 = true
		case strings.HasPrefix(r, "ip6 daddr != "+NonPublicNets6+" "):
			v6 = true
		default:
			t.Fatalf("edge rule without the non-public exclusion: %q", r)
		}
	}
	if !v4 || !v6 {
		t.Fatalf("edge rules missing (v4=%v v6=%v)", v4, v6)
	}
	for _, want := range []string{"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16"} {
		if !strings.Contains(NonPublicNets4, want) {
			t.Errorf("NonPublicNets4 lacks %s", want)
		}
	}
	for _, want := range []string{"::1", "fc00::/7", "fe80::/10"} {
		if !strings.Contains(NonPublicNets6, want) {
			t.Errorf("NonPublicNets6 lacks %s", want)
		}
	}
	// The guest segment and gateway sit inside the excluded 10/8.
	if !strings.HasPrefix(BridgeSubnet4, "10.") || !strings.HasPrefix(GatewayIP4, "10.") {
		t.Fatalf("guest segment %s / gateway %s moved out of 10.0.0.0/8: extend NonPublicNets4", BridgeSubnet4, GatewayIP4)
	}
}

// Every element of the exclusion sets classifies as non-public by the standard
// library, and representative public addresses fall outside them.
func TestNonPublicNetsMatchNetipClassification(t *testing.T) {
	inSet := func(set string, a netip.Addr) bool {
		for _, e := range strings.Split(strings.Trim(set, "{} "), ",") {
			e = strings.TrimSpace(e)
			if !strings.Contains(e, "/") {
				if a == netip.MustParseAddr(e) {
					return true
				}
				continue
			}
			if netip.MustParsePrefix(e).Contains(a) {
				return true
			}
		}
		return false
	}
	for _, s := range []string{"10.42.0.1", "10.0.0.5", "172.16.3.4", "172.31.255.1", "192.168.1.10", "100.100.1.1", "127.0.0.1", "169.254.169.254"} {
		a := netip.MustParseAddr(s)
		if !inSet(NonPublicNets4, a) {
			t.Errorf("%s must be excluded from the edge rule", s)
		}
	}
	for _, s := range []string{"::1", "fd11:17ec:184c::1", "fd7a:115c:a1e0::1", "fe80::1"} {
		if !inSet(NonPublicNets6, netip.MustParseAddr(s)) {
			t.Errorf("%s must be excluded from the edge rule", s)
		}
	}
	for _, s := range []string{"203.0.113.88", "172.32.0.1", "192.169.0.1", "100.128.0.1", "8.8.8.8"} {
		if inSet(NonPublicNets4, netip.MustParseAddr(s)) {
			t.Errorf("public %s must stay reachable on the edge ports", s)
		}
	}
	for _, s := range []string{"2001:db8::1", "2a01:4f8::1"} {
		if inSet(NonPublicNets6, netip.MustParseAddr(s)) {
			t.Errorf("public %s must stay reachable on the edge ports", s)
		}
	}
}

// IPv6 housekeeping a guest stack sends unprompted must not show up as audit
// hits, and none of it is TCP or reaches a host service.
func TestGuestInputAcceptsIPv6Housekeeping(t *testing.T) {
	var r string
	for _, x := range GuestInputRules(prodGuestInput(ModeAudit)) {
		if strings.HasPrefix(x, "icmpv6 type ") {
			r = x
		}
	}
	for _, typ := range []string{"nd-router-solicit", "nd-neighbor-solicit", "nd-neighbor-advert", "mld-listener-report", "mld2-listener-report", "echo-request"} {
		if !strings.Contains(r, typ) {
			t.Errorf("icmpv6 allow %q lacks %s", r, typ)
		}
	}
	for _, typ := range []string{"nd-router-advert", "nd-redirect", "mld-listener-query"} {
		if strings.Contains(r, typ+",") || strings.Contains(r, typ+" ") {
			t.Errorf("icmpv6 allow %q must not accept %s from a guest", r, typ)
		}
	}
}

func TestGuestInputExtraPortsAreTheEscapeHatch(t *testing.T) {
	base := GuestInputRules(prodGuestInput(ModeEnforce))
	for _, r := range base {
		if strings.HasPrefix(r, "tcp dport") {
			t.Fatalf("no operator ports by default, got %q", r)
		}
	}
	one := GuestInputRules(prodGuestInput(ModeEnforce, "7470"))
	if !contains(one, "tcp dport 7470 accept") {
		t.Fatalf("single extra port: %q", one)
	}
	two := GuestInputRules(prodGuestInput(ModeEnforce, "5000", "7470"))
	if !contains(two, "tcp dport { 5000, 7470 } accept") {
		t.Fatalf("two extra ports: %q", two)
	}
	if two[len(two)-2] != "tcp dport { 5000, 7470 } accept" {
		t.Fatalf("extra ports must sit just before the catch-all: %q", two)
	}
}

func TestParsePortList(t *testing.T) {
	for _, c := range []struct {
		raw           string
		ports, skiped []string
	}{
		{"", nil, nil},
		{" , ", nil, nil},
		{"7470", []string{"7470"}, nil},
		{"7470,5000", []string{"5000", "7470"}, nil},
		{" 5000 , 7470 ,5000", []string{"5000", "7470"}, nil},
		{"9000-9010,80", []string{"80", "9000-9010"}, nil},
		{"9000-9000", []string{"9000"}, nil},
		{"0,65536,-1,10-5,abc,1e3", nil, []string{"0", "65536", "-1", "10-5", "abc", "1e3"}},
		{"22; flush ruleset", nil, []string{"22; flush ruleset"}},
		{"22 accept", nil, []string{"22 accept"}},
		{"{22}", nil, []string{"{22}"}},
		{"+22", nil, []string{"+22"}},
		{"0022", []string{"22"}, nil},
		{"65535,1", []string{"1", "65535"}, nil},
	} {
		p, s := ParsePortList(c.raw)
		if !reflect.DeepEqual(p, c.ports) || !reflect.DeepEqual(s, c.skiped) {
			t.Errorf("ParsePortList(%q) = %q, %q; want %q, %q", c.raw, p, s, c.ports, c.skiped)
		}
	}
}

func TestParseGuestInputMode(t *testing.T) {
	for _, c := range []struct {
		in   string
		mode Mode
		ok   bool
	}{
		{"", ModeEnforce, true},
		{"enforce", ModeEnforce, true},
		{" AUDIT ", ModeAudit, true},
		{"off", ModeEnforce, false},
		{"0", ModeEnforce, false},
	} {
		m, ok := ParseGuestInputMode(c.in)
		if m != c.mode || ok != c.ok {
			t.Errorf("ParseGuestInputMode(%q) = %s,%v; want %s,%v", c.in, m, ok, c.mode, c.ok)
		}
	}
}

func TestGuestInputTagIdentifiesTheGeneration(t *testing.T) {
	a := GuestInputTag(GuestInputRules(prodGuestInput(ModeEnforce)))
	if !strings.HasPrefix(a, "pt-gin ") {
		t.Fatalf("tag %q", a)
	}
	for name, g := range map[string]GuestInput{
		"audit": prodGuestInput(ModeAudit),
		"extra": prodGuestInput(ModeEnforce, "7470"),
	} {
		if GuestInputTag(GuestInputRules(g)) == a {
			t.Fatalf("%s: a different chain must carry a different tag", name)
		}
	}
	if GuestInputTag(GuestInputRules(prodGuestInput(ModeEnforce))) != a {
		t.Fatal("tag must be deterministic")
	}
}

func TestGuestInputRulesetShape(t *testing.T) {
	g := prodGuestInput(ModeEnforce)
	rs := GuestInputRuleset(g)
	for _, want := range []string{
		"add table inet platinum_filter\n",
		"add counter inet platinum_filter c_guest_in\n",
		"add chain inet platinum_filter pt_guest_in { type filter hook input priority -10 ; policy accept ; }\n",
		"flush chain inet platinum_filter pt_guest_in\n",
	} {
		if !strings.Contains(rs, want) {
			t.Fatalf("ruleset missing %q:\n%s", want, rs)
		}
	}
	// Never anything that touches another object's state.
	for _, forbidden := range []string{"delete", "flush table", "flush ruleset", "reset", "flush chain inet platinum_filter input", "flush chain inet platinum_filter forward"} {
		if strings.Contains(rs, forbidden) {
			t.Fatalf("ruleset contains %q:\n%s", forbidden, rs)
		}
	}
	tag := GuestInputTag(GuestInputRules(g))
	n := 0
	for _, line := range strings.Split(rs, "\n") {
		if strings.HasPrefix(line, "add rule inet platinum_filter pt_guest_in ") {
			n++
			if !strings.HasSuffix(line, `comment "`+tag+`"`) {
				t.Fatalf("untagged rule: %q", line)
			}
		}
	}
	if n != len(GuestInputRules(g)) {
		t.Fatalf("ruleset has %d rules, want %d", n, len(GuestInputRules(g)))
	}
}

// guestInputJSON builds the `nft -j list table inet platinum_filter` shape for
// a chain holding n rules tagged tag, the last one ending in drop if drop.
func guestInputJSON(hook string, prio, n int, tag string, drop bool) string {
	var b strings.Builder
	b.WriteString(`{"nftables":[{"table":{"family":"inet","name":"platinum_filter"}},`)
	b.WriteString(`{"chain":{"family":"inet","name":"pt_guest_in","table":"platinum_filter","type":"filter","hook":"` + hook + `","prio":` + strconv.Itoa(prio) + `}}`)
	for i := 0; i < n; i++ {
		verdict := `{"accept":null}`
		if i == n-1 && drop {
			verdict = `{"counter":"c_guest_in"},{"drop":null}`
		} else if i == n-1 {
			verdict = `{"counter":"c_guest_in"}`
		}
		b.WriteString(`,{"rule":{"family":"inet","table":"platinum_filter","chain":"pt_guest_in","comment":"` + tag + `","expr":[` + verdict + `]}}`)
	}
	b.WriteString(`]}`)
	return b.String()
}

func TestVerifyGuestInput(t *testing.T) {
	g := prodGuestInput(ModeEnforce)
	rules := GuestInputRules(g)
	tag := GuestInputTag(rules)
	parse := func(s string) *Doc {
		d, err := Parse([]byte(s))
		if err != nil {
			t.Fatal(err)
		}
		return d
	}
	if err := VerifyGuestInput(parse(guestInputJSON("input", -10, len(rules), tag, true)), g); err != nil {
		t.Fatalf("healthy chain: %v", err)
	}
	for name, c := range map[string]struct {
		doc string
		g   GuestInput
	}{
		"missing":        {`{"nftables":[{"table":{"family":"inet","name":"platinum_filter"}}]}`, g},
		"wrong hook":     {guestInputJSON("forward", -10, len(rules), tag, true), g},
		"wrong prio":     {guestInputJSON("input", 0, len(rules), tag, true), g},
		"no drop":        {guestInputJSON("input", -10, len(rules), tag, false), g},
		"old generation": {guestInputJSON("input", -10, len(rules), "pt-gin 00000000", true), g},
		"short":          {guestInputJSON("input", -10, len(rules)-1, tag, true), g},
		"extra ports now wanted": {guestInputJSON("input", -10, len(rules), tag, true),
			prodGuestInput(ModeEnforce, "7470")},
	} {
		if err := VerifyGuestInput(parse(c.doc), c.g); err == nil {
			t.Errorf("%s: verified, want an error", name)
		}
	}
	// An operator rule appended to our chain is drift too.
	d := parse(guestInputJSON("input", -10, len(rules), tag, true))
	extra := parse(`{"nftables":[{"rule":{"family":"inet","table":"platinum_filter","chain":"pt_guest_in","expr":[{"accept":null}]}}]}`)
	d.Nftables = append(d.Nftables, extra.Nftables...)
	if err := VerifyGuestInput(d, g); err == nil {
		t.Error("untagged extra rule: verified, want an error")
	}
	// Audit verifies without a drop.
	ga := prodGuestInput(ModeAudit)
	ra := GuestInputRules(ga)
	if err := VerifyGuestInput(parse(guestInputJSON("input", -10, len(ra), GuestInputTag(ra), false)), ga); err != nil {
		t.Fatalf("audit chain: %v", err)
	}
}

func TestGuestInputChainNeedsRebuild(t *testing.T) {
	parse := func(s string) *Doc { d, _ := Parse([]byte(s)); return d }
	if GuestInputChainNeedsRebuild(parse(`{"nftables":[]}`)) {
		t.Fatal("absent chain is not drift: `add chain` creates it")
	}
	if GuestInputChainNeedsRebuild(parse(guestInputJSON("input", -10, 1, "x", true))) {
		t.Fatal("right spec is not drift")
	}
	if !GuestInputChainNeedsRebuild(parse(guestInputJSON("input", 0, 1, "x", true))) {
		t.Fatal("wrong priority must be rebuilt")
	}
}

// Same guard as TestRulesetIsAcceptedByNft: runs wherever nft is installed and
// privileged (Linux CI as root), skips elsewhere.
func TestGuestInputRulesetIsAcceptedByNft(t *testing.T) {
	nft, err := exec.LookPath("nft")
	if err != nil {
		t.Skip("nft not installed; this guard runs on Linux CI")
	}
	for _, g := range []GuestInput{
		prodGuestInput(ModeEnforce), prodGuestInput(ModeAudit),
		prodGuestInput(ModeEnforce, "7470"), prodGuestInput(ModeEnforce, "5000", "7470", "9000-9010"),
	} {
		cmd := exec.Command(nft, "--check", "-f", "-")
		cmd.Stdin = strings.NewReader(GuestInputDocument(g))
		out, err := cmd.CombinedOutput()
		if err != nil {
			if strings.Contains(string(out), "Operation not permitted") || strings.Contains(string(out), "Permission denied") {
				t.Skip("nft --check needs privileges here; CI runs as root")
			}
			t.Fatalf("nft rejected the guest input ruleset: %v\n%s\n%s", err, out, GuestInputDocument(g))
		}
	}
}

func contains(v []string, s string) bool {
	for _, x := range v {
		if x == s {
			return true
		}
	}
	return false
}
