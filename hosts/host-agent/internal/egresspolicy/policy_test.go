package egresspolicy

import (
	"fmt"
	"net/netip"
	"strings"
	"testing"
)

func mustParse(t *testing.T, w Wire) *Policy {
	t.Helper()
	p, err := Parse(w)
	if err != nil {
		t.Fatalf("Parse(%+v): %v", w, err)
	}
	return p
}

func mustReject(t *testing.T, w Wire, why string) {
	t.Helper()
	if p, err := Parse(w); err == nil {
		t.Fatalf("%s: expected rejection, got %+v", why, p)
	}
}

// ── the root sink: nothing dangerous may reach nft argv ─────────────────────

func TestParseRejectsNftArgvInjection(t *testing.T) {
	// nft joins its argv into one buffer and re-parses it, so a value carrying a
	// space or ';' would execute extra statements as root. The control plane
	// rejects these too; this is the second, independent gate.
	for _, evil := range []string{
		"1.1.1.1/32 accept ; flush ruleset",
		"1.1.1.1/32;drop",
		"1.1.1.1/32\naccept",
		"1.1.1.1/32 || true",
		"$(id)", "`id`", "{1.1.1.1}", "1.1.1.1/32 counter",
		"", " ", "1.1.1.1/32 ", " 1.1.1.1/32",
		"::1/128", "2001:db8::/32", // v6: the rule is `ip daddr`, v4-only
		"1.1.1", "999.1.1.1", "1.2.3.4/33", "1.2.3.4/-1",
	} {
		mustReject(t, Wire{V: 2, Deny: []string{evil}}, fmt.Sprintf("deny %q", evil))
		mustReject(t, Wire{V: 2, Allow: []string{evil}, Deny: []string{AllTraffic}}, fmt.Sprintf("allow %q", evil))
	}
}

func TestParseRejectsHostBitsAndBridgeSubnet(t *testing.T) {
	mustReject(t, Wire{V: 2, Deny: []string{"10.1.2.3/24"}}, "host bits set")
	mustReject(t, Wire{V: 2, Allow: []string{"10.42.0.0/16"}, Deny: []string{AllTraffic}}, "bridge subnet")
	mustReject(t, Wire{V: 2, Allow: []string{"10.42.7.0/24"}, Deny: []string{AllTraffic}}, "inside bridge subnet")
	mustReject(t, Wire{V: 2, Allow: []string{"10.42.1.5/32"}, Deny: []string{AllTraffic}}, "single neighbour")
}

func TestParseAcceptsBroadSupersets(t *testing.T) {
	// "allow everything" is a legitimate policy and is indistinguishable from a
	// superset that happens to contain the bridge. It is safe because the
	// cross-tenant drop is rule #1 and nft is first-match-wins — asserted by
	// TestFilterRulesAlwaysStartWithCrossTenantDrop. The control plane accepts
	// these too (apps/api/src/api/egressCidr.ts); diverging would 500 a create
	// that the CP already blessed.
	for _, c := range []string{"0.0.0.0/0", "10.0.0.0/8"} {
		p := mustParse(t, Wire{V: 2, Allow: []string{c}, Deny: []string{AllTraffic}})
		if p.Decide("", addr("10.42.1.5")) != VerdictAllowByCIDR {
			t.Fatalf("%s should be an allow at the policy layer", c)
		}
		// ...and the chain still drops the neighbour before that allow is read.
		if first := strings.Join(p.FilterRules()[0], " "); first != "ip daddr 10.42.0.0/16 drop" {
			t.Fatalf("%s: isolation drop not first: %q", c, first)
		}
	}
}

func TestParseRejectsOversizedLists(t *testing.T) {
	big := make([]string, 65)
	for i := range big {
		big[i] = fmt.Sprintf("10.%d.%d.0/24", i/256, i%256)
	}
	mustReject(t, Wire{V: 2, Deny: big}, "65 deny entries")
}

// ── the wire sink: nothing dangerous may reach an HTTP header ───────────────

func ruleWire(headers map[string]string) Wire {
	return Wire{V: 2, Proxy: true, Rules: []Rule{{Host: "api.example.com", Headers: headers}}}
}

func TestParseRejectsHeaderSmuggling(t *testing.T) {
	for _, v := range []string{
		"a\r\nX-Injected: 1",
		"a\nX-Injected: 1",
		"a\rX: 1",
		"a\r\n\r\nGET /admin HTTP/1.1\r\nHost: x\r\n\r\n",
		"a\x00b", "a\x7fb", "café",
	} {
		mustReject(t, ruleWire(map[string]string{"X-H": v}), fmt.Sprintf("value %q", v))
	}
	for _, n := range []string{"X-H\r\nEvil", "X H", "X:H", "", "X\x00H", strings.Repeat("a", 65)} {
		mustReject(t, ruleWire(map[string]string{n: "v"}), fmt.Sprintf("name %q", n))
	}
}

func TestParseRejectsFramingHeaders(t *testing.T) {
	// Overriding these desynchronizes the proxy↔origin stream, which is request
	// smuggling by another route. Case must not matter.
	for _, n := range []string{
		"Host", "host", "HOST", "Content-Length", "content-length", "Transfer-Encoding",
		"Connection", "Upgrade", "Keep-Alive", "TE", "Trailer", "Expect",
		"Proxy-Authorization", "Proxy-Authenticate", "Proxy-Connection",
	} {
		mustReject(t, ruleWire(map[string]string{n: "x"}), "header "+n)
	}
}

func TestParseAcceptsOrdinaryHeaders(t *testing.T) {
	p := mustParse(t, ruleWire(map[string]string{"X-Header": "Content", "Authorization": "Bearer abc"}))
	if got := p.RuleFor("api.example.com"); got["X-Header"] != "Content" || got["Authorization"] != "Bearer abc" {
		t.Fatalf("headers not preserved: %v", got)
	}
}

func TestParseRejectsTooManyHeadersAndHosts(t *testing.T) {
	many := map[string]string{}
	for i := 0; i < 17; i++ {
		many[fmt.Sprintf("X-H%d", i)] = "v"
	}
	mustReject(t, ruleWire(many), "17 headers")

	var rules []Rule
	for i := 0; i < 33; i++ {
		rules = append(rules, Rule{Host: fmt.Sprintf("h%d.example.com", i), Headers: map[string]string{"X-H": "v"}})
	}
	mustReject(t, Wire{V: 2, Proxy: true, Rules: rules}, "33 rule hosts")
}

// ── domains ─────────────────────────────────────────────────────────────────

func TestNormalizeDomain(t *testing.T) {
	for in, want := range map[string]string{
		"API.Example.COM.":   "api.example.com",
		"*.Foo.com":          "*.foo.com",
		"  a.b.c  ":          "a.b.c",
		"xn--80ak6aa92e.com": "xn--80ak6aa92e.com", // punycode passes through
	} {
		got, err := NormalizeDomain(in)
		if err != nil || got != want {
			t.Fatalf("NormalizeDomain(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	for _, bad := range []string{
		"https://example.com", "example.com:443", "example.com/p", "exa mple.com",
		"foo.*.com", "*foo.com", "**.foo.com", "foo..com", ".foo.com", "foo-.com",
		"-foo.com", "foo_bar.com", "exämple.com", "*.", "*", "", "  ",
		strings.Repeat("a", 64) + ".com",
		"ex;ample.com", "ex$ample.com", "ex`ample.com", "ex\nample.com", "ex\x00.com",
	} {
		if got, err := NormalizeDomain(bad); err == nil {
			t.Fatalf("NormalizeDomain(%q) accepted as %q", bad, got)
		}
	}
}

func TestMatchDomainWildcardSemantics(t *testing.T) {
	p := mustParse(t, Wire{V: 2, Proxy: true, Deny: []string{AllTraffic},
		Domains: []string{"example.com", "*.github.com"}})

	for _, h := range []string{"example.com", "EXAMPLE.COM", "example.com.", "a.github.com", "a.b.github.com"} {
		if !p.MatchDomain(h) {
			t.Fatalf("expected match: %q", h)
		}
	}
	for _, h := range []string{
		"github.com",          // "*.github.com" does not match the parent itself
		"notexample.com",      // suffix confusion
		"example.com.evil.io", // the allowed name as a LABEL of an attacker domain
		"evil.io",
		"xexample.com",
		"", " ",
	} {
		if p.MatchDomain(h) {
			t.Fatalf("unexpected match: %q", h)
		}
	}
}

func TestDomainFilteringRequiresDefaultDeny(t *testing.T) {
	// A domain allow-list under default-allow reads like a restriction and is
	// not one. Refuse rather than install it.
	mustReject(t, Wire{V: 2, Proxy: true, Domains: []string{"a.com"}}, "no deny-all")
	mustReject(t, Wire{V: 2, Proxy: true, Domains: []string{"a.com"}, Deny: []string{"8.8.8.8/32"}}, "partial deny")
	mustParse(t, Wire{V: 2, Proxy: true, Domains: []string{"a.com"}, Deny: []string{AllTraffic}})
}

func TestProxyFlagMustMatchContent(t *testing.T) {
	// A policy claiming proxy=false while carrying domains would install nft
	// rules that silently never engage; the reverse would arm a proxy for a
	// pure-CIDR policy. Both are refused.
	mustReject(t, Wire{V: 2, Proxy: false, Domains: []string{"a.com"}, Deny: []string{AllTraffic}}, "domains without proxy")
	mustReject(t, Wire{V: 2, Proxy: true, Allow: []string{"1.1.1.1/32"}, Deny: []string{AllTraffic}}, "proxy without content")
}

func TestRuleOnlyProxyPreservesDefaultOpenEgress(t *testing.T) {
	p := mustParse(t, Wire{V: 2, Proxy: true, Rules: []Rule{{
		Host: "api.example.com", Headers: map[string]string{"Authorization": "Bearer placeholder"},
	}}})
	for _, tc := range []struct {
		host string
		addr string
	}{
		{"api.example.com", "203.0.113.10"},
		{"github.com", "198.51.100.20"},
		{"", "192.0.2.30"},
	} {
		if got := p.Decide(tc.host, addr(tc.addr)); got != VerdictAllowByCIDR {
			t.Fatalf("Decide(%q, %s) = %v, want ordinary default-open allow", tc.host, tc.addr, got)
		}
	}
	if !p.HostReachable("api.example.com") || !p.HostReachable("unrelated.example") {
		t.Fatal("a rule-only default-open proxy must not turn its transform hosts into a network allow-list")
	}
	if got := p.RuleFor("api.example.com")["Authorization"]; got != "Bearer placeholder" {
		t.Fatalf("credential transform = %q, want it preserved", got)
	}
	if got := p.RuleFor("github.com"); got != nil {
		t.Fatalf("unrelated host inherited transform: %v", got)
	}
}

// ── decision precedence ─────────────────────────────────────────────────────

func addr(s string) netip.Addr { return netip.MustParseAddr(s) }

func TestDecidePrecedence(t *testing.T) {
	p := mustParse(t, Wire{V: 2, Deny: []string{AllTraffic}, Allow: []string{"1.1.1.1/32"}})
	if v := p.Decide("", addr("1.1.1.1")); v != VerdictAllowByCIDR {
		t.Fatalf("allow must beat deny: %v", v)
	}
	if v := p.Decide("", addr("9.9.9.9")); v != VerdictDeny {
		t.Fatalf("default-deny must deny: %v", v)
	}

	open := mustParse(t, Wire{V: 2})
	if v := open.Decide("", addr("9.9.9.9")); v != VerdictAllowByCIDR {
		t.Fatalf("absent policy must allow: %v", v)
	}

	dom := mustParse(t, Wire{V: 2, Proxy: true, Deny: []string{AllTraffic}, Domains: []string{"ok.com"}})
	if v := dom.Decide("ok.com", addr("9.9.9.9")); v != VerdictAllowByDomain {
		t.Fatalf("domain must win over deny-all: %v", v)
	}
	if v := dom.Decide("bad.com", addr("9.9.9.9")); v != VerdictDeny {
		t.Fatalf("unlisted domain must be denied: %v", v)
	}
	// No hostname at all (raw-IP TLS, or a hello with no SNI) falls back to the
	// address decision — which under default-deny is a deny.
	if v := dom.Decide("", addr("9.9.9.9")); v != VerdictDeny {
		t.Fatalf("no-SNI under default-deny must be denied: %v", v)
	}
}

func TestExplicitDenyWinsOverDomainButNotExplicitAllow(t *testing.T) {
	p := mustParse(t, Wire{V: 2, Proxy: true,
		Allow:   []string{"203.0.113.7/32"},
		Deny:    []string{"198.51.100.0/24", "203.0.113.0/24", AllTraffic},
		Domains: []string{"api.example.com"},
	})
	if got := p.Decide("api.example.com", addr("198.51.100.9")); got != VerdictDeny {
		t.Fatalf("domain grant overrode explicit deny: %v", got)
	}
	if got := p.Decide("api.example.com", addr("203.0.113.7")); got != VerdictAllowByCIDR {
		t.Fatalf("explicit address allow must retain precedence: %v", got)
	}
	if got := p.Decide("api.example.com", addr("192.0.2.8")); got != VerdictAllowByDomain {
		t.Fatalf("domain grant must still punch through catch-all default deny: %v", got)
	}
	if p.AllowsDomainAddress(addr("198.51.100.9")) {
		t.Fatal("resolved domain address inside an explicit deny was allowed")
	}
	if !p.AllowsDomainAddress(addr("203.0.113.7")) {
		t.Fatal("resolved domain address with an explicit allow was denied")
	}
	if !p.AllowsDomainAddress(addr("192.0.2.8")) {
		t.Fatal("catch-all default deny must not defeat the explicit domain grant")
	}
}

func TestHostReachableSeparatesDefaultOpenFromDefaultDeny(t *testing.T) {
	open := mustParse(t, Wire{V: 2, Proxy: true, Rules: []Rule{{Host: "api.example.com", Headers: map[string]string{"X-Key": "v"}}}})
	if !open.HostReachable("api.example.com") {
		t.Fatal("default-open transform host reported unreachable")
	}
	restricted := mustParse(t, Wire{V: 2, Proxy: true, Deny: []string{AllTraffic}, Domains: []string{"allowed.example"}})
	if !restricted.HostReachable("allowed.example") {
		t.Fatal("derived domain exception did not punch through default deny")
	}
	if restricted.HostReachable("blocked.example") {
		t.Fatal("host outside a default-deny domain allow-list reported reachable")
	}
}

func TestDecideUnmapsV4In6(t *testing.T) {
	p := mustParse(t, Wire{V: 2, Deny: []string{"9.9.9.9/32"}})
	if v := p.Decide("", netip.MustParseAddr("::ffff:9.9.9.9")); v != VerdictDeny {
		t.Fatalf("v4-in-v6 must not dodge a deny: %v", v)
	}
}

// An exact rule wins whenever there is one, even one that sets no header (a
// placeholder-substitution grant): the wildcard's static header would otherwise
// overwrite the header the guest put its placeholder in for that host.
func TestRuleForPrefersAnExactRuleWithNoHeaders(t *testing.T) {
	for _, order := range [][]Rule{
		{{Host: "*.example.com", Headers: map[string]string{"Authorization": "Bearer tenant-static"}},
			{Host: "api.example.com", Substitute: []string{"authorization"}}},
		{{Host: "api.example.com", Substitute: []string{"authorization"}},
			{Host: "*.example.com", Headers: map[string]string{"Authorization": "Bearer tenant-static"}}},
	} {
		p := mustParse(t, Wire{V: 2, Proxy: true, Rules: order})
		if got := p.RuleFor("api.example.com"); len(got) != 0 {
			t.Fatalf("RuleFor(api.example.com) = %v: the wildcard's header would overwrite the guest's placeholder", got)
		}
		if got := p.ExactSubstituteFor("api.example.com"); len(got) != 1 || got[0] != "authorization" {
			t.Fatalf("substitute = %v", got)
		}
		if got := p.RuleFor("other.example.com")["Authorization"]; got != "Bearer tenant-static" {
			t.Fatalf("the wildcard no longer applies to other hosts: %q", got)
		}
	}
}

func TestRuleForPrefersExactOverWildcard(t *testing.T) {
	p := mustParse(t, Wire{V: 2, Proxy: true, Rules: []Rule{
		{Host: "*.example.com", Headers: map[string]string{"X-Which": "wild"}},
		{Host: "api.example.com", Headers: map[string]string{"X-Which": "exact"}},
	}})
	if got := p.RuleFor("api.example.com")["X-Which"]; got != "exact" {
		t.Fatalf("exact rule must win: %q", got)
	}
	if got := p.RuleFor("other.example.com")["X-Which"]; got != "wild" {
		t.Fatalf("wildcard should apply: %q", got)
	}
	if got := p.RuleFor("example.com"); got != nil {
		t.Fatalf("parent must not match a wildcard rule: %v", got)
	}
	if got := p.ExactRuleFor("other.example.com"); got != nil {
		t.Fatalf("exact lookup accepted wildcard transform: %v", got)
	}
}

// ── nft compilation ─────────────────────────────────────────────────────────

func joined(rules [][]string) []string {
	out := make([]string, len(rules))
	for i, r := range rules {
		out[i] = strings.Join(r, " ")
	}
	return out
}

func TestFilterRulesOrderIsTheSemantics(t *testing.T) {
	p := mustParse(t, Wire{V: 2, Proxy: true,
		Deny: []string{AllTraffic}, Allow: []string{"1.1.1.1/32"},
		AllowDNS: []string{"8.8.8.8/32"}, Domains: []string{"ok.com"}})
	got := joined(p.FilterRulesLogged("egress_pt_tap_7"))
	want := []string{
		"ip daddr 10.42.0.0/16 drop", // cross-tenant, never overridable
		// No resolver accept: under default-deny :53 is redirected to the host
		// resolver, so an accept would only reopen 8.8.8.8 as a DNS tunnel.
		"ip daddr 1.1.1.1/32 accept", // allow before deny → allow wins
		`ip daddr 0.0.0.0/0 limit rate 10/second burst 20 packets log group 4210 prefix "egress_pt_tap_7"`,
		"ip daddr 0.0.0.0/0 drop",
		"accept",
	}
	if len(got) != len(want) {
		t.Fatalf("got %d rules %v, want %d", len(got), got, len(want))
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("rule %d = %q, want %q", i, got[i], want[i])
		}
	}
}

func TestFilterRulesAlwaysStartWithCrossTenantDrop(t *testing.T) {
	for _, w := range []Wire{
		{V: 2},
		{V: 2, Allow: []string{"0.0.0.0/0"}},
		{V: 1, Mode: "allow", CIDRs: nil},
		{V: 1, Mode: "deny", CIDRs: []string{"1.1.1.1/32"}},
	} {
		p := mustParse(t, w)
		first := strings.Join(p.FilterRules()[0], " ")
		if first != "ip daddr 10.42.0.0/16 drop" {
			t.Fatalf("%+v: first rule is %q", w, first)
		}
	}
}

func TestRedirectRulesExcludeTheBridgeSubnet(t *testing.T) {
	p := mustParse(t, Wire{V: 2, Proxy: true, Deny: []string{AllTraffic}, Domains: []string{"a.com"}})
	got := joined(p.RedirectRules("10.42.1.5", 18050))
	if len(got) != 1 {
		t.Fatalf("want 1 redirect rule, got %v", got)
	}
	// Without the daddr exclusion, redirect (a prerouting hook) would divert
	// sandbox→sandbox traffic past pt_xtenant and pt_l2_v1 entirely.
	if !strings.Contains(got[0], "ip daddr != 10.42.0.0/16") {
		t.Fatalf("redirect rule must exclude the bridge subnet: %q", got[0])
	}
	if !strings.Contains(got[0], "ip saddr 10.42.1.5") || !strings.Contains(got[0], "redirect to :18050") {
		t.Fatalf("bad redirect rule: %q", got[0])
	}
}

func TestDNSIsRedirectedOnlyUnderDefaultDeny(t *testing.T) {
	deny := mustParse(t, Wire{V: 2, Deny: []string{AllTraffic}, Allow: []string{"1.1.1.1/32"}})
	got := joined(deny.DNSRedirectRules("10.42.1.5", 18053))
	if len(got) != 2 || got[0] != "ip saddr 10.42.1.5 udp dport 53 redirect to :18053" ||
		got[1] != "ip saddr 10.42.1.5 tcp dport 53 redirect to :18053" {
		t.Fatalf("default-deny must send every :53 query to the host resolver: %v", got)
	}
	// A deny-list policy restricts no name; a resolver accept stays where the
	// CP sent one, and DNS is not intercepted.
	list := mustParse(t, Wire{V: 2, Deny: []string{"8.8.4.4/32"}, AllowDNS: []string{"8.8.8.8/32"}})
	if r := list.DNSRedirectRules("10.42.1.5", 18053); r != nil {
		t.Fatalf("a deny-list policy must leave DNS alone: %v", r)
	}
	if !strings.Contains(strings.Join(joined(list.FilterRules()), "|"), "ip daddr 8.8.8.8/32 udp dport 53 accept") {
		t.Fatal("a policy that is not default-deny keeps its resolver accept")
	}
	if strings.Contains(strings.Join(joined(list.FilterRules()), "|"), "log group") {
		t.Fatal("FilterRules (no prefix) must add no log rule")
	}
}

func TestDomainAddressOKRefusesRebindingUnderDefaultDeny(t *testing.T) {
	p := mustParse(t, Wire{V: 2, Proxy: true, Deny: []string{AllTraffic}, Allow: []string{"192.168.7.0/24"}, Domains: []string{"ok.example"}})
	for a, want := range map[string]bool{
		"93.184.215.14":   true,  // public
		"10.1.2.3":        false, // RFC 1918
		"172.16.0.9":      false,
		"192.168.7.4":     true, // inside an explicit address allow
		"192.168.8.4":     false,
		"127.0.0.1":       false,
		"169.254.169.254": false,
		"100.100.1.1":     false, // CGNAT
		"10.42.0.9":       false, // a neighbour
		"0.0.0.0":         false,
	} {
		if got := p.DomainAddressOK(addr(a)); got != want {
			t.Errorf("DomainAddressOK(%s) = %v, want %v", a, got, want)
		}
	}
	open := mustParse(t, Wire{V: 2, Proxy: true, Rules: []Rule{{Host: "api.example.com", Headers: map[string]string{"X-A": "b"}}}})
	if !open.DomainAddressOK(addr("10.1.2.3")) || open.DomainAddressOK(addr("127.0.0.1")) {
		t.Fatal("a default-open policy keeps CheckDialable's parity with the forward path")
	}
}

func TestRedirectRulesAbsentWithoutProxy(t *testing.T) {
	p := mustParse(t, Wire{V: 2, Deny: []string{AllTraffic}, Allow: []string{"1.1.1.1/32"}})
	if r := p.RedirectRules("10.42.1.5", 18050); r != nil {
		t.Fatalf("pure-CIDR policy must not arm the proxy: %v", r)
	}
}

// ── v1 compatibility ────────────────────────────────────────────────────────

func TestV1TranslationMatchesTheDocumentedSemantics(t *testing.T) {
	// mode="allow" → listed CIDRs dropped, default accept.
	p := mustParse(t, Wire{V: 1, Mode: "allow", CIDRs: []string{"1.1.1.1/32"}})
	if p.Decide("", addr("1.1.1.1")) != VerdictDeny || p.Decide("", addr("9.9.9.9")) != VerdictAllowByCIDR {
		t.Fatal("v1 allow-mode mistranslated")
	}
	// mode="deny" → listed CIDRs accepted, default drop.
	p = mustParse(t, Wire{V: 1, Mode: "deny", CIDRs: []string{"1.1.1.1/32"}})
	if p.Decide("", addr("1.1.1.1")) != VerdictAllowByCIDR || p.Decide("", addr("9.9.9.9")) != VerdictDeny {
		t.Fatal("v1 deny-mode mistranslated")
	}
	// Both documented kill-all forms.
	for _, w := range []Wire{{V: 1, Mode: "deny"}, {V: 1, Mode: "allow", CIDRs: []string{AllTraffic}}} {
		if mustParse(t, w).Decide("", addr("9.9.9.9")) != VerdictDeny {
			t.Fatalf("%+v should kill all egress", w)
		}
	}
	mustReject(t, Wire{V: 1, Mode: "nonsense"}, "bad v1 mode")
	mustReject(t, Wire{V: 0}, "missing v1 mode")
}

func TestV1PayloadCannotSmuggleV2Fields(t *testing.T) {
	// A v1 payload that also carries domains/rules must have them ignored, not
	// honoured — otherwise the version gate is decorative.
	p := mustParse(t, Wire{V: 1, Mode: "deny", CIDRs: []string{"1.1.1.1/32"},
		Domains: []string{"evil.com"}, Proxy: true,
		Rules: []Rule{{Host: "a.com", Headers: map[string]string{"X": "y"}}}})
	if p.Proxy || len(p.Domains) != 0 || len(p.Rules) != 0 {
		t.Fatalf("v1 payload leaked v2 fields: %+v", p)
	}
}

func TestNeedsCAOnlyForTransforms(t *testing.T) {
	dom := mustParse(t, Wire{V: 2, Proxy: true, Deny: []string{AllTraffic}, Domains: []string{"a.com"}})
	if dom.NeedsCA() {
		t.Fatal("domain filtering reads SNI in the clear — it must never need an MITM CA")
	}
	tr := mustParse(t, ruleWire(map[string]string{"X-H": "v"}))
	if !tr.NeedsCA() {
		t.Fatal("a transform on HTTPS requires termination")
	}
}

func TestFingerprintIsStableAndSensitive(t *testing.T) {
	a := mustParse(t, Wire{V: 2, Deny: []string{AllTraffic}, Allow: []string{"1.1.1.1/32", "8.8.8.8/32"}})
	b := mustParse(t, Wire{V: 2, Deny: []string{AllTraffic}, Allow: []string{"8.8.8.8/32", "1.1.1.1/32"}})
	if a.Fingerprint() != b.Fingerprint() {
		t.Fatal("order must not change the fingerprint")
	}
	c := mustParse(t, Wire{V: 2, Deny: []string{AllTraffic}, Allow: []string{"1.1.1.1/32"}})
	if a.Fingerprint() == c.Fingerprint() {
		t.Fatal("a different policy must have a different fingerprint")
	}
}

func TestUpstreamPolicy(t *testing.T) {
	if _, err := Parse(Wire{V: 2, Upstream: true}); err == nil {
		t.Fatal("upstream without proxy accepted: the redirect would never be installed")
	}
	if _, err := Parse(Wire{V: 2, Bypass: []string{"example.com"}}); err == nil {
		t.Fatal("bypass without upstream accepted")
	}
	if _, err := Parse(Wire{V: 2, Proxy: true, Upstream: true, Bypass: []string{"https://example.com"}}); err == nil {
		t.Fatal("a bypass entry with a scheme was accepted")
	}
	if _, err := Parse(Wire{V: 1, Mode: "allow", Upstream: true, Proxy: true}); err != nil {
		t.Fatalf("v1 replay must ignore v2 fields: %v", err)
	}

	p, err := Parse(Wire{V: 2, Proxy: true, Upstream: true, Bypass: []string{"Registry.NPMJS.org.", "*.pythonhosted.org"}})
	if err != nil {
		t.Fatal(err)
	}
	for host, want := range map[string]bool{
		"registry.npmjs.org":     false,
		"files.pythonhosted.org": false,
		"pythonhosted.org":       true, // *.x does not match x itself
		"shop.example":           true,
		"":                       true, // unnamed connections cannot match a bypass
	} {
		if got := p.ViaUpstream(host); got != want {
			t.Errorf("ViaUpstream(%q) = %v, want %v", host, got, want)
		}
	}
	if p.Unrestricted() {
		t.Fatal("an upstream policy reads as unrestricted, which would leave guest IPv6 open around it")
	}
	if len(p.RedirectRules("10.42.0.9", 18050)) != 1 {
		t.Fatal("an upstream policy installs no :80/:443 redirect")
	}
	rules := p.FilterRules()
	if got := strings.Join(rules[1], " "); got != "udp dport != 53 drop" {
		t.Fatalf("second filter rule = %q, want the UDP drop right after the cross-tenant drop", got)
	}
	open, _ := Parse(Wire{V: 2})
	for _, r := range open.FilterRules() {
		if strings.Contains(strings.Join(r, " "), "udp dport != 53") {
			t.Fatal("a policy without upstream drops UDP")
		}
	}
	q, _ := Parse(Wire{V: 2, Proxy: true, Upstream: true})
	if p.Fingerprint() == q.Fingerprint() || q.Fingerprint() == open.Fingerprint() {
		t.Fatal("fingerprint ignores upstream or bypass, so a change would be skipped as redundant")
	}
}

// A managed-proxy browser's policy (apps/api/src/api/network.ts
// browserResidential): upstream with no bypass, DNS to the image's resolvers,
// and webOnly. Measured on Dev 2026-12-03 before it: Chromium loaded
// http://portquiz.net:8080 from the host's address while :443 left residential,
// held Google's GCM connection on :5228 from it, and resolved over 1.1.1.1 and
// 8.8.8.8 from it.
func browserWire() Wire {
	return Wire{V: 2, Proxy: true, Upstream: true, WebOnly: true, AllowDNS: []string{"1.1.1.1/32", "8.8.8.8/32"}}
}

func TestWebOnlyDropsEverythingButDNSAndTheProxy(t *testing.T) {
	p := mustParse(t, browserWire())
	got := joined(p.FilterRulesLogged("egress_pt_tap_7"))
	want := []string{
		"ip daddr 10.42.0.0/16 drop",
		"udp dport != 53 drop",
		"ip daddr 1.1.1.1/32 udp dport 53 accept",
		"ip daddr 1.1.1.1/32 tcp dport 53 accept",
		"ip daddr 8.8.8.8/32 udp dport 53 accept",
		"ip daddr 8.8.8.8/32 tcp dport 53 accept",
		// What is left (TCP to :8080 or :5228, ICMP, DNS to another resolver) is
		// recorded for GET /network/blocked, then dropped.
		`limit rate 10/second burst 20 packets log group 4210 prefix "egress_pt_tap_7"`,
		"drop",
	}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("rules:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	// No listener: no log rule, the same drop.
	if last := joined(p.FilterRules()); last[len(last)-1] != "drop" || strings.Contains(strings.Join(last, "\n"), "log group") {
		t.Fatalf("unlogged rules = %v", last)
	}
	// :80/:443 still go to the proxy, and through the upstream with nothing bypassed.
	if r := joined(p.RedirectRules("10.42.0.9", 18050)); len(r) != 1 || !strings.Contains(r[0], "tcp dport { 80, 443 }") {
		t.Fatalf("redirect = %v", r)
	}
	for _, host := range []string{"github.com", "registry.npmjs.org", "x.platinum.dev", ""} {
		if !p.ViaUpstream(host) {
			t.Errorf("ViaUpstream(%q) = false with an empty bypass list", host)
		}
	}
	// Not default-deny: the proxy admits every name, and DNS is not redirected.
	if p.DefaultDeny() || p.Decide("example.com", netip.MustParseAddr("93.184.216.34")) == VerdictDeny {
		t.Fatal("webOnly must not refuse names: only the ports outside the proxy close")
	}
	if p.DNSRedirectRules("10.42.0.9", 18053) != nil {
		t.Fatal("webOnly redirected DNS to the host resolver, which refuses names not on an allow-list")
	}
}

func TestWebOnlyWithoutItIsTheUpstreamAsBefore(t *testing.T) {
	w := browserWire()
	w.WebOnly = false
	got := joined(mustParse(t, w).FilterRules())
	if got[len(got)-1] != "accept" {
		t.Fatalf("a policy without webOnly must still end in accept, got %v", got)
	}
}

func TestWebOnlyParse(t *testing.T) {
	mustReject(t, Wire{V: 2, WebOnly: true}, "webOnly without upstream")
	mustReject(t, Wire{V: 2, Proxy: true, Domains: []string{"a.com"}, Deny: []string{AllTraffic}, WebOnly: true}, "webOnly without upstream, proxy armed by domains")
	allow := browserWire()
	allow.Allow = []string{"203.0.113.0/24"}
	mustReject(t, allow, "webOnly with an address allow, which the terminal drop would contradict")
	// A v1 replay never carries it, whatever the payload says.
	v1 := mustParse(t, Wire{V: 1, Mode: "allow", WebOnly: true, Upstream: true, Proxy: true})
	if v1.WebOnly {
		t.Fatal("a v1 payload smuggled webOnly")
	}
	// An explicit deny keeps working beside it (the proxy refuses those addresses).
	deny := browserWire()
	deny.Deny = []string{"198.51.100.0/24"}
	mustParse(t, deny)
}

// A policy without webOnly fingerprints exactly as before the field existed,
// and one with it differs. Nothing in the agent compares fingerprints today
// (Fingerprint and FingerprintHash have no production caller); this keeps the
// function an exact identity of the policy for whatever does next.
func TestFingerprintUnchangedWithoutWebOnly(t *testing.T) {
	w := browserWire()
	w.WebOnly = false
	without := mustParse(t, w)
	if fp := without.Fingerprint(); strings.Contains(fp, "w=") || !strings.HasSuffix(fp, "u=true;p=true") {
		t.Fatalf("fingerprint without webOnly changed shape: %q", fp)
	}
	if with := mustParse(t, browserWire()); with.Fingerprint() == without.Fingerprint() {
		t.Fatal("turning webOnly on must change the fingerprint")
	}
}

// ── docs verification, prod 2026-11-16 ──────────────────────────────────────
//
// The verification reported three hostname policies as refusing names they
// allow. These pin what the policy itself decides for every connection those
// probes made. The probes followed redirects (Python urllib and fetch do by
// default), and a live re-run on one sandbox showed the first hop admitted
// every time: s3.amazonaws.com/ answered 307, raw.githubusercontent.com/ 301
// and avatars.githubusercontent.com/ 302. What was refused was the hop AFTER
// the redirect, to aws.amazon.com and github.com, which the policies do not
// list. objects.githubusercontent.com/ answers 404 with no redirect, which is
// why it was the one that "worked".

// evidencePolicy is the prod policy shape: the three allow_out entries plus
// the depth case, under the documented catch-all deny, with the resolvers the
// control plane adds to every hostname allow-list (GUEST_RESOLVERS).
func evidencePolicy(t *testing.T) *Policy {
	t.Helper()
	return mustParse(t, Wire{V: 2, Proxy: true,
		Allow:    []string{"8.8.8.8/32"},
		Deny:     []string{AllTraffic},
		Domains:  []string{"s3.amazonaws.com", "*.githubusercontent.com", "*.github.com", "*.ubuntu.com"},
		AllowDNS: []string{"1.1.1.1/32", "8.8.8.8/32"},
	})
}

func TestEvidenceHostnameRulesDecideByNameNotByAddress(t *testing.T) {
	p := evidencePolicy(t)
	// Addresses are the ones the names resolved to on 2026-11-16. The four
	// githubusercontent names share Fastly's 185.199.108-111.133, and
	// s3.amazonaws.com answers eight rotating A records with a 2 s TTL. Neither
	// matters: no hostname rule is ever turned into an address allow.
	for _, tc := range []struct {
		host, dst string
		want      Verdict
		why       string
	}{
		{"s3.amazonaws.com", "16.182.73.0", VerdictAllowByDomain, "exact entry, one rotating A record"},
		{"s3.amazonaws.com", "52.216.8.1", VerdictAllowByDomain, "exact entry, an address the guest cached earlier"},
		{"raw.githubusercontent.com", "185.199.108.133", VerdictAllowByDomain, "wildcard, CDN address"},
		{"avatars.githubusercontent.com", "185.199.109.133", VerdictAllowByDomain, "wildcard, CDN address"},
		{"objects.githubusercontent.com", "185.199.108.133", VerdictAllowByDomain, "wildcard, same CDN address"},
		{"github.com", "185.199.108.133", VerdictDeny, "same CDN address as the allowed names: the name decides"},
		{"github.com", "140.82.121.4", VerdictDeny, "where raw/avatars root redirects; *.github.com excludes github.com"},
		{"aws.amazon.com", "18.239.36.84", VerdictDeny, "where s3.amazonaws.com/ redirects; not listed"},
		{"us.archive.ubuntu.com", "91.189.91.81", VerdictAllowByDomain, "*.ubuntu.com at depth two"},
		{"", "8.8.8.8", VerdictAllowByCIDR, "https://8.8.8.8/ sends no server name"},
		{"dns.google", "8.8.8.8", VerdictAllowByCIDR, "where https://8.8.8.8/ redirects, guest picked 8.8.8.8"},
		{"dns.google", "8.8.4.4", VerdictDeny, "the same redirect when the guest picked 8.8.4.4 (see AllowedAddress)"},
	} {
		if got := p.Decide(tc.host, addr(tc.dst)); got != tc.want {
			t.Errorf("Decide(%q, %s) = %v, want %v: %s", tc.host, tc.dst, got, tc.want, tc.why)
		}
	}
}

func TestAllowedAddressPicksOnlyAnExplicitAllow(t *testing.T) {
	p := evidencePolicy(t)
	// Default-deny: the guest's DNS answers only allow-listed names, so a host
	// lookup of a refused server name would be a DNS channel out.
	if p.ResolvesRefusedNames() {
		t.Fatal("a default-deny policy resolves guest-chosen names on the host")
	}
	// dns.google answers both orders; either must land on 8.8.8.8.
	for _, answer := range [][]netip.Addr{
		{addr("8.8.4.4"), addr("8.8.8.8")},
		{addr("8.8.8.8"), addr("8.8.4.4")},
		{addr("::ffff:8.8.4.4"), addr("::ffff:8.8.8.8")},
	} {
		got, ok := p.AllowedAddress(answer)
		if !ok || got != addr("8.8.8.8") {
			t.Errorf("AllowedAddress(%v) = %v %v, want 8.8.8.8", answer, got, ok)
		}
	}
	// The catch-all deny and the domain list grant no address.
	if got, ok := p.AllowedAddress([]netip.Addr{addr("8.8.4.4"), addr("185.199.108.133")}); ok {
		t.Fatalf("AllowedAddress admitted %v, which no address allow covers", got)
	}
	// An explicit deny does not beat an explicit allow, same as Decide.
	q := mustParse(t, Wire{V: 2, Allow: []string{"203.0.113.0/24"}, Deny: []string{"203.0.113.7/32", AllTraffic}})
	if got, ok := q.AllowedAddress([]netip.Addr{addr("203.0.113.7")}); !ok || got != addr("203.0.113.7") {
		t.Fatalf("AllowedAddress = %v %v; an explicit allow must keep its precedence over a narrower deny", got, ok)
	}
	if v := q.Decide("", addr("203.0.113.7")); v != VerdictAllowByCIDR {
		t.Fatalf("Decide disagrees with AllowedAddress: %v", v)
	}
	names := mustParse(t, Wire{V: 2, Proxy: true, Deny: []string{AllTraffic}, Domains: []string{"ok.example"},
		AllowDNS: []string{"1.1.1.1/32"}})
	if names.ResolvesRefusedNames() {
		t.Fatal("a hostname-only policy resolves refused names, so every refusal would pay a lookup")
	}
	// Default-deny, an address allow, a transform rule and no hostname rule:
	// the proxy is armed and the guest has no DNS. Resolving its server names
	// on the host would hand it a DNS channel the policy never granted.
	noDNS := mustParse(t, Wire{V: 2, Proxy: true, Allow: []string{"8.8.8.8/32"}, Deny: []string{AllTraffic},
		Rules: []Rule{{Host: "api.example.com", Headers: map[string]string{"X-Tenant": "acme"}}}})
	if noDNS.ResolvesRefusedNames() {
		t.Fatal("a policy that grants no DNS lets the proxy resolve guest-chosen names")
	}
	// Default-open with an address allow: the guest resolves anything already.
	open := mustParse(t, Wire{V: 2, Proxy: true, Allow: []string{"8.8.8.8/32"}, Deny: []string{"8.8.4.4/32"},
		Rules: []Rule{{Host: "api.example.com", Headers: map[string]string{"X-Tenant": "acme"}}}})
	if !open.ResolvesRefusedNames() {
		t.Fatal("a default-open policy with an address allow does not resolve refused names")
	}
	var nilPolicy *Policy
	if _, ok := nilPolicy.AllowedAddress([]netip.Addr{addr("8.8.8.8")}); ok || nilPolicy.ResolvesRefusedNames() {
		t.Fatal("a nil policy admitted an address")
	}
}

// ── placeholder-mode substitution grants ────────────────────────────────────

func TestParseSubstitute(t *testing.T) {
	p, err := Parse(Wire{V: 2, Proxy: true, Rules: []Rule{
		{Host: "API.Example.com", Substitute: []string{"X-Api-Key", "authorization", "x-api-key"}},
	}})
	if err != nil {
		t.Fatalf("a substitute-only rule must parse: %v", err)
	}
	if got := p.ExactSubstituteFor("api.example.com"); strings.Join(got, ",") != "authorization,x-api-key" {
		t.Fatalf("substitute = %v, want lowercased, deduplicated, sorted", got)
	}
	if !p.NeedsCA() {
		t.Fatal("a substitute-only rule terminates TLS, so it needs the CA")
	}
	if got := p.RuleFor("api.example.com"); len(got) != 0 {
		t.Fatalf("a substitute-only rule must set no headers, got %v", got)
	}
	if got := p.ExactSubstituteFor("other.example.com"); got != nil {
		t.Fatalf("an unrelated host got a grant: %v", got)
	}

	// The proxy flag must agree: a substitute-only rule is a rule.
	if _, err := Parse(Wire{V: 2, Proxy: false, Rules: []Rule{{Host: "a.example.com", Substitute: []string{"authorization"}}}}); err == nil {
		t.Fatal("proxy=false with a substitute rule must be refused")
	}
	for name, w := range map[string]Wire{
		"wildcard host":    {V: 2, Proxy: true, Rules: []Rule{{Host: "*.example.com", Substitute: []string{"authorization"}}}},
		"forbidden header": {V: 2, Proxy: true, Rules: []Rule{{Host: "a.example.com", Substitute: []string{"host"}}}},
		"bad header name":  {V: 2, Proxy: true, Rules: []Rule{{Host: "a.example.com", Substitute: []string{"x api key"}}}},
	} {
		if _, err := Parse(w); err == nil {
			t.Fatalf("%s: must be refused", name)
		}
	}
	many := make([]string, maxHeadersPerHost+1)
	for i := range many {
		many[i] = fmt.Sprintf("x-h%d", i)
	}
	if _, err := Parse(Wire{V: 2, Proxy: true, Rules: []Rule{{Host: "a.example.com", Substitute: many}}}); err == nil {
		t.Fatal("more substitute headers than the per-host cap must be refused")
	}
}

// A rule without substitute must fingerprint exactly as before the field
// existed: a changed fingerprint re-applies the policy, and a re-apply tears
// down the sandbox's live connections — on every host roll, for every sandbox.
func TestFingerprintUnchangedWithoutSubstitute(t *testing.T) {
	p, err := Parse(Wire{V: 2, Proxy: true, Rules: []Rule{{Host: "a.example.com", Headers: map[string]string{"X-K": "v"}}}})
	if err != nil {
		t.Fatal(err)
	}
	if fp := p.Fingerprint(); strings.Contains(fp, "{") {
		t.Fatalf("fingerprint of a rule without substitute changed shape: %q", fp)
	}
	q, err := Parse(Wire{V: 2, Proxy: true, Rules: []Rule{{Host: "a.example.com", Headers: map[string]string{"X-K": "v"}, Substitute: []string{"authorization"}}}})
	if err != nil {
		t.Fatal(err)
	}
	if p.Fingerprint() == q.Fingerprint() {
		t.Fatal("adding a substitution grant must change the fingerprint, or it would never be applied")
	}
}
