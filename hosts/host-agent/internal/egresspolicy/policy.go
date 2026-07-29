// Package egresspolicy holds the per-sandbox network policy: its wire shape,
// its host-side re-validation, the nftables rules it compiles to, and the
// matching logic the egress proxy uses at connection time.
//
// Like internal/netguard this package is deliberately PURE — no exec, no
// nftables, no root, no Linux-only syscalls — so every decision that matters
// can be unit-tested on any platform. The code that shells out to nft and owns
// sockets lives in cmd/host-agent (egress.go, egressproxy.go).
//
// ── Ordering is the semantics ───────────────────────────────────────────────
// The control plane's model (apps/api/src/api/network.ts) has an allow list and
// a deny list live at once, with "allow always wins". nft is first-match-wins,
// so that is expressed purely by emission order:
//
//  1. drop  → the sandbox /16          (cross-tenant, never overridable)
//  2. accept→ DNS resolvers, port 53   (only when domain filtering is on)
//  3. accept→ every Allow CIDR         (allow wins because it is emitted first)
//  4. drop  → every Deny CIDR          ('0.0.0.0/0' here = default-deny)
//  5. accept                           (terminal: absent policy, egress is open)
//
// ── Why the host re-validates ───────────────────────────────────────────────
// Every CIDR reaches `nft ... ip daddr <cidr> ...` in root argv, where nft
// re-parses the joined buffer — so a value carrying a space or ';' executes
// extra nft statements as root. The control plane already rejects those
// (apps/api/src/api/egressCidr.ts), and this package rejects them AGAIN. A
// validator that only exists on the far side of an RPC is one bug away from
// being no validator at all.
package egresspolicy

import (
	"fmt"
	"net/netip"
	"regexp"
	"sort"
	"strings"
)

// Wire is the JSON the control plane sends in a `sandbox.egress_policy`
// command. Fields mirror NetworkPolicy in apps/api/src/api/network.ts 1:1.
//
// Mode/CIDRs are the ORIGINAL v1 surface. They are still populated by the CP as
// a conservative approximation so that a host-agent predating this file keeps
// enforcing something never weaker than the real policy (see legacyView in
// network.ts). A host-agent that understands V >= 2 ignores them entirely.
type Wire struct {
	V        int      `json:"v"`
	Mode     string   `json:"mode"`
	CIDRs    []string `json:"cidrs"`
	Allow    []string `json:"allow"`
	Deny     []string `json:"deny"`
	Domains  []string `json:"domains"`
	AllowDNS []string `json:"allowDns"`
	Rules    []Rule   `json:"rules"`
	Proxy    bool     `json:"proxy"`
}

// Rule is a per-host request transform.
type Rule struct {
	Host    string            `json:"host"`
	Headers map[string]string `json:"headers"`
}

// Policy is the validated, canonical form. Construct it only via Parse.
type Policy struct {
	Allow    []netip.Prefix
	Deny     []netip.Prefix
	AllowDNS []netip.Prefix
	// Domains admitted on :80/:443, lowercased. A leading "*." is a subtree
	// wildcard.
	Domains []string
	// Rules keyed by the same domain syntax as Domains.
	Rules []Rule
	// Proxy is true when :80/:443 must be redirected into the egress proxy.
	Proxy bool

	// raw copies, kept so the nft builder emits exactly the strings that were
	// validated rather than re-formatting a netip.Prefix into something subtly
	// different.
	allowRaw, denyRaw, dnsRaw []string
}

// AllTraffic is the CIDR that means "everything" on both sides of the wire.
const AllTraffic = "0.0.0.0/0"

// cidrRe is the ONLY charset that may reach nft argv. Deliberately narrower
// than netip.ParsePrefix accepts: no spaces, no ';', no shell metacharacters,
// no IPv6 (the rule is `ip daddr`, v4-only).
var cidrRe = regexp.MustCompile(`^[0-9]{1,3}(\.[0-9]{1,3}){3}(/[0-9]{1,2})?$`)

// domainRe mirrors DOMAIN_RE in apps/api/src/api/network.ts. ASCII only: an IDN
// hostname could never be compared byte-wise against the SNI/Host value read
// off the wire, so accepting one would silently never match.
var domainRe = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$`)

// numericRe matches a value made only of digits and dots — an address offered
// where a domain was expected. Mirrors LOOKS_NUMERIC in the control plane.
var numericRe = regexp.MustCompile(`^[0-9.]+$`)

// headerNameRe is the RFC 7230 token charset.
var headerNameRe = regexp.MustCompile("^[!#$%&'*+\\-.^_`|~0-9A-Za-z]+$")

// forbiddenHeaders may never be set by a transform: they control message
// framing (overriding them desynchronizes the proxy↔origin stream, which is
// request smuggling) or speak for the proxy hop itself.
var forbiddenHeaders = map[string]bool{
	"host": true, "content-length": true, "transfer-encoding": true,
	"connection": true, "upgrade": true, "keep-alive": true, "te": true,
	"trailer": true, "expect": true, "proxy-authenticate": true,
	"proxy-authorization": true, "proxy-connection": true,
}

const (
	maxList           = 64
	maxRuleHosts      = 32
	maxHeadersPerHost = 16
	maxHeaderNameLen  = 64
	maxHeaderValueLen = 1024
	maxDomainLen      = 253
)

// BridgeSubnet is the /16 the host allocator hands out. Traffic to it is
// cross-tenant and is dropped unconditionally, ahead of any tenant rule.
var BridgeSubnet = netip.MustParsePrefix("10.42.0.0/16")

func parseCIDR(s, field string) (netip.Prefix, string, error) {
	if !cidrRe.MatchString(s) {
		return netip.Prefix{}, "", fmt.Errorf("%s: invalid IPv4 CIDR %q", field, s)
	}
	if !strings.Contains(s, "/") {
		s += "/32"
	}
	p, err := netip.ParsePrefix(s)
	if err != nil || !p.Addr().Is4() {
		return netip.Prefix{}, "", fmt.Errorf("%s: invalid IPv4 CIDR %q", field, s)
	}
	if p.Masked() != p {
		return netip.Prefix{}, "", fmt.Errorf("%s: %q has host bits set", field, s)
	}
	return p, s, nil
}

func parseCIDRList(in []string, field string) ([]netip.Prefix, []string, error) {
	if len(in) > maxList {
		return nil, nil, fmt.Errorf("%s: too many entries (%d max)", field, maxList)
	}
	var ps []netip.Prefix
	var raws []string
	for _, s := range in {
		p, raw, err := parseCIDR(s, field)
		if err != nil {
			return nil, nil, err
		}
		ps = append(ps, p)
		raws = append(raws, raw)
	}
	return ps, raws, nil
}

// NormalizeDomain validates and canonicalizes one domain-or-wildcard entry.
func NormalizeDomain(raw string) (string, error) {
	d := strings.ToLower(strings.TrimSpace(raw))
	d = strings.TrimSuffix(d, ".")
	wildcard := false
	if strings.HasPrefix(d, "*.") {
		wildcard, d = true, d[2:]
	}
	if d == "" || len(d) > maxDomainLen || !domainRe.MatchString(d) {
		return "", fmt.Errorf("invalid domain %q", raw)
	}
	// An address is not a domain. domainRe admits "127.0.0.1" (digits and dots
	// are legal label characters), and the control plane's validator rejects it
	// (apps/api/src/api/network.ts) — two validators for one concept must agree,
	// or a value the CP calls a CIDR becomes a "domain" on the host.
	if numericRe.MatchString(d) {
		return "", fmt.Errorf("%q is an address, not a domain", raw)
	}
	if wildcard {
		return "*." + d, nil
	}
	return d, nil
}

// Parse validates a wire payload and returns the canonical Policy. Every error
// is fatal for the apply: a policy that is half-understood must never be
// half-installed.
func Parse(w Wire) (*Policy, error) {
	// A pre-v2 control plane (or a replay of a stored v1 policy) sends only
	// mode+cidrs. Translate it into the v2 shape using exactly the mapping the
	// CP uses, so there is one enforcement path and not two.
	if w.V < 2 {
		switch w.Mode {
		case "allow":
			w.Allow, w.Deny = nil, w.CIDRs
		case "deny":
			w.Allow, w.Deny = w.CIDRs, []string{AllTraffic}
		default:
			return nil, fmt.Errorf("mode must be allow|deny")
		}
		w.Domains, w.AllowDNS, w.Rules, w.Proxy = nil, nil, nil, false
	}

	p := &Policy{Proxy: w.Proxy}
	var err error
	if p.Allow, p.allowRaw, err = parseCIDRList(w.Allow, "allow"); err != nil {
		return nil, err
	}
	if p.Deny, p.denyRaw, err = parseCIDRList(w.Deny, "deny"); err != nil {
		return nil, err
	}
	if p.AllowDNS, p.dnsRaw, err = parseCIDRList(w.AllowDNS, "allowDns"); err != nil {
		return nil, err
	}
	// An allow entry that TARGETS the sandbox /16 is refused: neighbours are
	// isolated, and an accept naming them inside a tenant chain would be a
	// standing invitation to a future ordering bug.
	//
	// Broad supersets (0.0.0.0/0, 10.0.0.0/8) are deliberately NOT refused —
	// "allow everything" is a legitimate policy, they cannot be distinguished
	// from one, and the CP accepts them too (apps/api/src/api/egressCidr.ts).
	// They are safe because the cross-tenant drop is emitted FIRST and nft is
	// first-match-wins, so no allow can ever reach a neighbour. Mirror the CP's
	// rule exactly: inside 10.42/16 and no broader than it.
	for _, pfx := range p.Allow {
		if pfx.Bits() >= BridgeSubnet.Bits() && BridgeSubnet.Contains(pfx.Addr()) {
			return nil, fmt.Errorf("allow: %s targets the sandbox subnet %s", pfx, BridgeSubnet)
		}
	}
	if len(w.Domains) > maxList {
		return nil, fmt.Errorf("domains: too many entries (%d max)", maxList)
	}
	for _, d := range w.Domains {
		n, err := NormalizeDomain(d)
		if err != nil {
			return nil, err
		}
		p.Domains = append(p.Domains, n)
	}
	if len(w.Rules) > maxRuleHosts {
		return nil, fmt.Errorf("rules: too many hosts (%d max)", maxRuleHosts)
	}
	for _, r := range w.Rules {
		host, err := NormalizeDomain(r.Host)
		if err != nil {
			return nil, fmt.Errorf("rule host: %w", err)
		}
		if len(r.Headers) > maxHeadersPerHost {
			return nil, fmt.Errorf("rule %s: too many headers (%d max)", host, maxHeadersPerHost)
		}
		hdrs := make(map[string]string, len(r.Headers))
		for k, v := range r.Headers {
			if err := validateHeader(k, v); err != nil {
				return nil, fmt.Errorf("rule %s: %w", host, err)
			}
			hdrs[k] = v
		}
		if len(hdrs) == 0 {
			continue
		}
		p.Rules = append(p.Rules, Rule{Host: host, Headers: hdrs})
	}
	// Domain filtering without a default-deny is a no-op that READS like a
	// restriction. The CP rejects it; refuse it here too rather than install a
	// policy whose author is certainly mistaken about what it does.
	if len(p.Domains) > 0 && !p.defaultDeny() {
		return nil, fmt.Errorf("domain filtering requires %s in deny", AllTraffic)
	}
	// Proxy must be armed whenever anything needs it, and must not be armed for
	// a pure-CIDR policy (that path stays entirely in nft: no proxy in the
	// datapath, no TLS termination, no added latency).
	if want := len(p.Domains) > 0 || len(p.Rules) > 0; want != p.Proxy {
		return nil, fmt.Errorf("proxy=%v contradicts domains=%d rules=%d", p.Proxy, len(p.Domains), len(p.Rules))
	}
	return p, nil
}

func validateHeader(name, value string) error {
	if name == "" || len(name) > maxHeaderNameLen || !headerNameRe.MatchString(name) {
		return fmt.Errorf("invalid header name %q", name)
	}
	if forbiddenHeaders[strings.ToLower(name)] {
		return fmt.Errorf("header %q cannot be set by a transform", name)
	}
	if len(value) > maxHeaderValueLen {
		return fmt.Errorf("header %q value too long", name)
	}
	// CR and LF would let the value terminate the header block early and inject
	// a second request into the upstream connection — smuggling via a header the
	// PROXY writes. Everything outside printable ASCII + HTAB is refused.
	for i := 0; i < len(value); i++ {
		if c := value[i]; c != '\t' && (c < 0x20 || c > 0x7e) {
			return fmt.Errorf("header %q value contains a control character", name)
		}
	}
	return nil
}

func (p *Policy) defaultDeny() bool {
	for _, d := range p.denyRaw {
		if d == AllTraffic {
			return true
		}
	}
	return false
}

// ── Connection-time matching ────────────────────────────────────────────────

// MatchDomain reports whether host is admitted by the domain allow-list.
// "*.foo.com" matches any subtree beneath foo.com but NOT foo.com itself —
// same as the CP's documented semantics.
func (p *Policy) MatchDomain(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	if h == "" {
		return false
	}
	for _, d := range p.Domains {
		if matchOne(d, h) {
			return true
		}
	}
	return false
}

func matchOne(pattern, host string) bool {
	if strings.HasPrefix(pattern, "*.") {
		return strings.HasSuffix(host, pattern[1:]) && len(host) > len(pattern)-1
	}
	return host == pattern
}

// RuleFor returns the headers to inject for host, or nil.
func (p *Policy) RuleFor(host string) map[string]string {
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	// Exact rules win over wildcard rules regardless of declaration order.
	for _, r := range p.Rules {
		if !strings.HasPrefix(r.Host, "*.") && r.Host == h {
			return r.Headers
		}
	}
	for _, r := range p.Rules {
		if strings.HasPrefix(r.Host, "*.") && matchOne(r.Host, h) {
			return r.Headers
		}
	}
	return nil
}

// Verdict is the outcome of a proxied connection's policy check.
type Verdict int

const (
	// VerdictDeny — refuse the connection.
	VerdictDeny Verdict = iota
	// VerdictAllowByDomain — admitted by the domain allow-list. The proxy must
	// re-resolve the hostname itself rather than trust the guest's chosen
	// destination address (see Decide).
	VerdictAllowByDomain
	// VerdictAllowByCIDR — admitted by address. Dial the original destination.
	VerdictAllowByCIDR
)

// Decide applies the policy to one proxied connection.
//
// host is the name the guest asked for (TLS SNI, or the HTTP Host header) and
// may be empty. dst is the original destination address recovered from the
// redirected socket.
//
// Precedence follows the control plane's contract exactly: allow beats deny,
// and an unmatched destination is allowed (absent policy, egress is open).
//
// The domain branch returns VerdictAllowByDomain rather than a plain allow on
// purpose. A guest controls BOTH the address it dials and the name it claims,
// so "SNI says google.com" is not evidence that the destination IS google.com —
// a hostile guest could point any address at an allowed name and walk straight
// through a domain allow-list. The proxy closes that by resolving the name
// itself and dialing the result, so claiming google.com gets you google.com.
func (p *Policy) Decide(host string, dst netip.Addr) Verdict {
	if host != "" && p.MatchDomain(host) {
		return VerdictAllowByDomain
	}
	dst = canonical(dst)
	for _, a := range p.Allow {
		if a.Contains(dst) {
			return VerdictAllowByCIDR
		}
	}
	for _, d := range p.Deny {
		if d.Contains(dst) {
			return VerdictDeny
		}
	}
	return VerdictAllowByCIDR
}

func canonical(a netip.Addr) netip.Addr {
	if a.Is4In6() {
		return a.Unmap()
	}
	return a
}

// ── nftables compilation ────────────────────────────────────────────────────

// FilterRules returns the per-sandbox filter chain, in order. Each element is
// the argv tail appended to `nft add rule inet platinum_filter <chain>`.
//
// Emission order IS the policy (see the package comment). Rule 1 is the
// cross-tenant drop and is not overridable by anything a tenant can express.
func (p *Policy) FilterRules() [][]string {
	rules := [][]string{
		{"ip", "daddr", BridgeSubnet.String(), "drop"},
	}
	// DNS carve-out, port 53 only. Domain filtering runs under default-deny, so
	// without this the resolver is unreachable and no allowed domain could ever
	// be looked up. Scoped to :53 rather than the whole address (which is what
	// a blanket /32 allow would do) so it cannot double as a DNS-over-HTTPS
	// tunnel to the same host on :443.
	for _, d := range p.dnsRaw {
		rules = append(rules,
			[]string{"ip", "daddr", d, "udp", "dport", "53", "accept"},
			[]string{"ip", "daddr", d, "tcp", "dport", "53", "accept"},
		)
	}
	for _, a := range p.allowRaw {
		rules = append(rules, []string{"ip", "daddr", a, "accept"})
	}
	for _, d := range p.denyRaw {
		rules = append(rules, []string{"ip", "daddr", d, "drop"})
	}
	// Terminal verdict. Explicit rather than falling through to the generic
	// forward chain so the chain's meaning is readable in `nft list ruleset`
	// without knowing what follows the jump.
	rules = append(rules, []string{"accept"})
	return rules
}

// RedirectRules returns the nat prerouting rules that pull this sandbox's
// :80/:443 into the egress proxy, or nil when the policy needs no proxy.
//
// `ip daddr != <bridge subnet>` keeps sandbox→sandbox traffic OUT of the proxy
// so it stays on the forward path, where pt_xtenant and the bridge-level
// pt_l2_v1 drops are authoritative. Without it, redirect (a prerouting hook)
// would divert neighbour traffic past both of them and the proxy's own
// non-public-address refusal would be the only thing left standing.
func (p *Policy) RedirectRules(vmIP string, proxyPort int) [][]string {
	if !p.Proxy {
		return nil
	}
	return [][]string{{
		"ip", "saddr", vmIP,
		"ip", "daddr", "!=", BridgeSubnet.String(),
		"tcp", "dport", "{ 80, 443 }",
		"redirect", "to", fmt.Sprintf(":%d", proxyPort),
	}}
}

// Fingerprint is a stable string identifying an installed policy, used to skip
// redundant re-applies and to log what changed.
func (p *Policy) Fingerprint() string {
	var b strings.Builder
	w := func(tag string, xs []string) {
		s := append([]string(nil), xs...)
		sort.Strings(s)
		b.WriteString(tag)
		b.WriteString(strings.Join(s, ","))
		b.WriteString(";")
	}
	w("a=", p.allowRaw)
	w("d=", p.denyRaw)
	w("n=", p.dnsRaw)
	w("m=", p.Domains)
	rs := make([]string, 0, len(p.Rules))
	for _, r := range p.Rules {
		keys := make([]string, 0, len(r.Headers))
		for k := range r.Headers {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		parts := make([]string, 0, len(keys))
		for _, k := range keys {
			parts = append(parts, k+"="+r.Headers[k])
		}
		rs = append(rs, r.Host+"["+strings.Join(parts, "|")+"]")
	}
	w("r=", rs)
	fmt.Fprintf(&b, "p=%v", p.Proxy)
	return b.String()
}

// NeedsCA reports whether this policy requires an MITM certificate authority in
// the guest's trust store. True only when a transform must be applied to
// HTTPS — header injection into TLS is impossible without terminating it.
// A policy that only filters domains never needs one: SNI is readable without
// decrypting anything, so those connections are spliced untouched.
func (p *Policy) NeedsCA() bool { return len(p.Rules) > 0 }
