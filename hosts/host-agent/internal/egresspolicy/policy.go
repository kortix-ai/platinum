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
// a deny list live at once, with explicit address allows winning. nft is
// first-match-wins, so that is expressed purely by emission order:
//
//  1. drop  → the sandbox /16          (cross-tenant, never overridable)
//  2. accept→ DNS resolvers, port 53   (only a policy that is NOT default-deny;
//     under default-deny every :53 packet is
//     redirected to the host's resolver,
//     see DNSRedirectRules)
//  3. accept→ every Allow CIDR         (allow wins because it is emitted first)
//  4. drop  → every Deny CIDR          ('0.0.0.0/0' here = default-deny), each
//     preceded by a rate-limited NFLOG copy
//     when the caller asks for one
//  5. accept                           (terminal: absent policy, egress is open;
//     a WebOnly policy drops here instead,
//     after a rate-limited NFLOG copy)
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
	"crypto/sha256"
	"encoding/hex"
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
	// Upstream sends this sandbox's :80/:443 out through the residential proxy
	// the control plane hands out (upstream.go), except for Bypass hosts.
	Upstream bool     `json:"upstream"`
	Bypass   []string `json:"bypass"`
	// WebOnly (requires Upstream): the sandbox reaches the internet through
	// the egress proxy alone, TCP :80/:443. Every other packet it sends is
	// dropped, except DNS to the AllowDNS resolvers. The control plane sets it
	// for a managed-proxy browser (apps/api/src/api/network.ts
	// browserResidential): without it Chromium's other ports (a page on :8080,
	// Google's GCM on :5228) and its DNS left from this host's address. An
	// agent that predates the field ignores it and leaves those open, as before.
	WebOnly bool `json:"webOnly"`
}

// Rule is a per-host request transform.
//
// Headers are values the PROXY sets on every request to Host. Substitute is the
// other half of org secrets, placeholder mode: request header names (lowercase)
// in which a placeholder the GUEST put there may be swapped for the credential
// it stands for. Substitute carries no value and no placeholder, only names —
// which placeholder resolves, and to what, is the lease's business. Its
// presence is what marks Host as a credential destination for this sandbox, so
// the proxy terminates TLS for it before any lease has arrived.
type Rule struct {
	Host       string            `json:"host"`
	Headers    map[string]string `json:"headers"`
	Substitute []string          `json:"substitute,omitempty"`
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
	// Upstream: proxied connections leave through the residential proxy, except
	// to a host matching Bypass (same domain syntax as Domains).
	Upstream bool
	Bypass   []string
	// WebOnly: nothing leaves the sandbox past the egress chain but DNS to
	// AllowDNS; its :80/:443 are redirected to the proxy before the chain.
	WebOnly bool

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
		w.Upstream, w.Bypass, w.WebOnly = false, nil, false
	}

	p := &Policy{Proxy: w.Proxy, Upstream: w.Upstream, WebOnly: w.WebOnly}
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
		subst, err := parseSubstitute(host, r.Substitute)
		if err != nil {
			return nil, err
		}
		if len(hdrs) == 0 && len(subst) == 0 {
			continue
		}
		p.Rules = append(p.Rules, Rule{Host: host, Headers: hdrs, Substitute: subst})
	}
	if len(w.Bypass) > maxList {
		return nil, fmt.Errorf("bypass: too many entries (%d max)", maxList)
	}
	if len(w.Bypass) > 0 && !w.Upstream {
		return nil, fmt.Errorf("bypass requires upstream")
	}
	for _, d := range w.Bypass {
		n, err := NormalizeDomain(d)
		if err != nil {
			return nil, fmt.Errorf("bypass: %w", err)
		}
		p.Bypass = append(p.Bypass, n)
	}
	// WebOnly is a narrowing of the upstream's datapath: on its own there is no
	// proxy to carry :80/:443, and an address allow would read as "this address
	// on every port" while the chain's terminal drop refuses it.
	if w.WebOnly && !w.Upstream {
		return nil, fmt.Errorf("webOnly requires upstream")
	}
	if w.WebOnly && len(p.Allow) > 0 {
		return nil, fmt.Errorf("webOnly admits no address allow (%d given)", len(p.Allow))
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
	if want := len(p.Domains) > 0 || len(p.Rules) > 0 || p.Upstream; want != p.Proxy {
		return nil, fmt.Errorf("proxy=%v contradicts domains=%d rules=%d upstream=%v", p.Proxy, len(p.Domains), len(p.Rules), p.Upstream)
	}
	return p, nil
}

// parseSubstitute validates a rule's placeholder-substitution header names and
// returns them lowercased, deduplicated and sorted, so the canonical form (and
// therefore the fingerprint) does not depend on the order the CP wrote them in.
//
// A substitution grant is a CREDENTIAL destination, and a credential destination
// is an exact hostname: a wildcard covers subdomains an attacker can register or
// write to. The CP never emits one; refused here because `substitute` decides
// where plaintext may go and "the other side checked" is not observable.
func parseSubstitute(host string, names []string) ([]string, error) {
	if len(names) == 0 {
		return nil, nil
	}
	if strings.HasPrefix(host, "*.") {
		return nil, fmt.Errorf("rule %s: substitute requires an exact host, not a wildcard", host)
	}
	if len(names) > maxHeadersPerHost {
		return nil, fmt.Errorf("rule %s: too many substitute headers (%d max)", host, maxHeadersPerHost)
	}
	seen := make(map[string]bool, len(names))
	out := make([]string, 0, len(names))
	for _, n := range names {
		if err := ValidateHeaderName(n); err != nil {
			return nil, fmt.Errorf("rule %s: substitute: %w", host, err)
		}
		n = strings.ToLower(n)
		if seen[n] {
			continue
		}
		seen[n] = true
		out = append(out, n)
	}
	sort.Strings(out)
	return out, nil
}

func validateHeader(name, value string) error {
	if err := ValidateHeaderName(name); err != nil {
		return err
	}
	// CR and LF would let the value terminate the header block early and inject
	// a second request into the upstream connection — smuggling via a header the
	// PROXY writes. Everything outside printable ASCII + HTAB is refused.
	if err := ValidateHeaderValue(value, maxHeaderValueLen); err != nil {
		return fmt.Errorf("header %q: %w", name, err)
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

// Unrestricted reports whether the policy restricts nothing at all: no address
// allow or deny, no domains, no transforms, no proxy. The control plane sends
// this shape for an open network (an empty POST /network normalizes to it).
// Guest IPv6 is refused for every OTHER policy, because each rule here and the
// proxy redirect are IPv4 and IPv6 would route around them; an open policy has
// nothing to route around.
func (p *Policy) Unrestricted() bool {
	return p != nil && len(p.Allow) == 0 && len(p.Deny) == 0 && len(p.Domains) == 0 &&
		len(p.Rules) == 0 && !p.Proxy
}

// DefaultDeny reports whether the policy denies everything not explicitly
// allowed. This is a network-posture property, independent of whether exact
// HTTPS destinations carry host-injected credentials.
func (p *Policy) DefaultDeny() bool { return p.defaultDeny() }

// HostReachable reports whether the policy can admit an HTTPS request named
// for host, independent of the address it resolves to at request time.
//
// A matching domain is an explicit name grant and therefore punches through
// the catch-all default deny. Without one, a default-allow policy admits the
// host normally. The only impossible shape is a default-deny policy with no
// matching domain and no explicit allow-all CIDR. Address-specific denies are
// intentionally not guessed about here: the dial path resolves the name and
// applies AllowsDomainAddress to the real address immediately before connect.
func (p *Policy) HostReachable(host string) bool {
	if p == nil {
		return false
	}
	if p.MatchDomain(host) {
		return true
	}
	for _, a := range p.Allow {
		if a.Bits() == 0 {
			return true
		}
	}
	return !p.defaultDeny()
}

// HasExplicitDeny reports whether this policy has an address deny narrower
// than the catch-all default-deny marker. A proxied domain must be resolved and
// checked against these prefixes before the host dials it; checking only the
// guest-chosen original destination lets a forged SNI use an allowed decoy
// address to escort the proxy toward an explicitly denied resolved address.
func (p *Policy) HasExplicitDeny() bool {
	if p == nil {
		return false
	}
	for _, d := range p.Deny {
		if d.Bits() != 0 {
			return true
		}
	}
	return false
}

// AllowsDomainAddress applies the address half of a domain-authorized dial.
// Explicit address allows retain their documented precedence; an explicit deny
// then wins over the domain grant; the catch-all default deny is ignored
// because admitting named domains through it is the purpose of the grant.
func (p *Policy) AllowsDomainAddress(addr netip.Addr) bool {
	if p == nil {
		return false
	}
	addr = canonical(addr)
	for _, a := range p.Allow {
		if a.Contains(addr) {
			return true
		}
	}
	for _, d := range p.Deny {
		if d.Bits() != 0 && d.Contains(addr) {
			return false
		}
	}
	return true
}

// ResolvesRefusedNames reports whether the proxy may resolve the name of a
// refused connection to look for an allowed address (AllowedAddress). Both
// conditions are required:
//
//   - an explicit address allow exists. Without one no answer could match, and
//     a refusal should not cost a lookup.
//   - the guest can already resolve names itself: the policy opens DNS to the
//     resolvers (every hostname allow-list does), or it is default-open.
//     A default-deny policy with an address allow and only transform rules
//     arms the proxy but grants no DNS. There, a lookup per refused server
//     name would let the guest make the HOST query any name it likes, which
//     is a DNS channel out of a sandbox whose policy grants none.
//
// Under default-deny the guest's DNS is the host resolver, which answers only
// allow-listed names (DNSRedirectRules). A host lookup of a guest-chosen server
// name would then be the one DNS channel left, so it is refused whatever
// AllowDNS says: a CIDR-allowed host is reached by address under default-deny.
func (p *Policy) ResolvesRefusedNames() bool {
	return p != nil && len(p.Allow) > 0 && !p.defaultDeny()
}

// DomainAddressOK reports whether a name the policy admits may be answered
// with, or dialed at, addr. It is the one test shared by the host resolver's
// answers (what the guest learns) and the proxy's domain dial (what the host
// connects to), so the two cannot disagree. Under default-deny an address must
// be public, or inside an explicit address allow: an allow-listed name whose
// DNS points at a private, loopback, link-local or CGNAT address is a DNS
// rebinding attempt, and the guest could not reach that address directly
// either. A default-open policy keeps CheckDialable's parity with the forward
// path, which reaches RFC 1918 space.
func (p *Policy) DomainAddressOK(addr netip.Addr) bool {
	if p == nil || CheckDialable(addr) != nil || !p.AllowsDomainAddress(addr) {
		return false
	}
	if !p.defaultDeny() {
		return true
	}
	addr = canonical(addr)
	for _, a := range p.Allow {
		if a.Contains(addr) {
			return true
		}
	}
	return IsPublicAddr(addr)
}

// IsPublicAddr reports whether addr is a globally routable IPv4 or IPv6
// unicast address: not private, CGNAT, loopback, link-local, multicast,
// documentation-free reserved space or the sandbox bridge.
func IsPublicAddr(a netip.Addr) bool {
	a = canonical(a)
	if !a.IsValid() || !a.IsGlobalUnicast() || a.IsPrivate() || CheckDialable(a) != nil {
		return false
	}
	for _, p := range nonPublic {
		if p.Contains(a) {
			return false
		}
	}
	return true
}

// nonPublic is what IsGlobalUnicast and IsPrivate leave out: shared, IETF and
// benchmarking space that no public name should resolve to.
var nonPublic = []netip.Prefix{
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("2001:db8::/32"),
}

// AllowedAddress returns the first of addrs that an explicit address allow
// covers. The proxy calls it for a NAMED :80/:443 connection that Decide
// refused, with addrs being the host's own resolution of that name.
//
// The guest dials whichever address its own resolver ranked first, and a name
// with several A records reaches the proxy at a different one from one request
// to the next. dns.google answers 8.8.8.8 and 8.8.4.4 in rotating order, so
// under allow ["8.8.8.8"] the same request was admitted or refused on a coin
// flip: the docs verification of 2026-11-16 saw 2 of 5 refused, and a live
// re-run 2 of 6, always the tries whose resolver put 8.8.4.4 first. When the
// name resolves to an allowed address, the proxy dials that address instead of
// the guest's choice.
//
// This widens nothing. The connection lands on an address the policy already
// admits, one the guest could have dialed directly. A name that resolves to no
// allowed address stays refused, and claiming a name still never reaches the
// address the guest dialed. Allows keep their precedence over explicit denies,
// the same as in Decide.
func (p *Policy) AllowedAddress(addrs []netip.Addr) (netip.Addr, bool) {
	if p == nil {
		return netip.Addr{}, false
	}
	for _, a := range addrs {
		a = canonical(a)
		for _, pfx := range p.Allow {
			if pfx.Contains(a) {
				return a, true
			}
		}
	}
	return netip.Addr{}, false
}

// ValidateHeaderName reports whether name may be written by a transform. It is
// the name half of the check Parse already runs over every rule; exported so
// the secret store can run it at ARM time, where refusing costs nothing,
// instead of per-request, where a refusal keyed on a value is an oracle
// readable from inside the sandbox.
func ValidateHeaderName(name string) error {
	if name == "" || len(name) > maxHeaderNameLen || !headerNameRe.MatchString(name) {
		return fmt.Errorf("invalid header name %q", name)
	}
	if forbiddenHeaders[strings.ToLower(name)] {
		return fmt.Errorf("header %q cannot be set by a transform", name)
	}
	return nil
}

// ValidateHeaderValue reports whether value is safe to place in a header the
// PROXY writes: printable ASCII plus HTAB, no CR, no LF. Same reasoning as
// ValidateHeaderName — run it at store/arm time, never per request.
//
// maxLen of 0 means "use the transform limit". A caller with its own, larger
// bound (the secret store's, which is tied to the response scrubber's carry)
// passes it explicitly.
func ValidateHeaderValue(value string, maxLen int) error {
	if maxLen <= 0 {
		maxLen = maxHeaderValueLen
	}
	if len(value) > maxLen {
		return fmt.Errorf("value too long (%d bytes, %d max)", len(value), maxLen)
	}
	for i := 0; i < len(value); i++ {
		if c := value[i]; c != '\t' && (c < 0x20 || c > 0x7e) {
			return fmt.Errorf("value contains a control character at offset %d", i)
		}
	}
	return nil
}

// ── Connection-time matching ────────────────────────────────────────────────

// NormalizeHost canonicalizes a hostname read off the wire (an SNI, or a Host
// header) into the form the allow-lists are stored in: trimmed, lowercased, and
// with the root label's trailing dot removed.
//
// Exported because it is half of a matcher, and the other half (MatchOne) is
// exported too. A caller that normalized differently — or not at all — would be
// comparing "API.Stripe.com." against "api.stripe.com" and silently never
// matching, which for an allow-list is a fail-open the moment the caller treats
// "no match" as "not restricted".
func NormalizeHost(host string) string {
	return strings.TrimSuffix(strings.ToLower(strings.TrimSpace(host)), ".")
}

// MatchDomain reports whether host is admitted by the domain allow-list.
// "*.foo.com" matches any subtree beneath foo.com but NOT foo.com itself —
// same as the CP's documented semantics.
func (p *Policy) MatchDomain(host string) bool {
	h := NormalizeHost(host)
	if h == "" {
		return false
	}
	for _, d := range p.Domains {
		if MatchOne(d, h) {
			return true
		}
	}
	return false
}

// MatchOne reports whether one allow-list pattern admits one host.
//
// pattern must already be normalized (NormalizeDomain) and host must already be
// normalized (NormalizeHost) — this function does neither, deliberately, so
// that every caller shares ONE definition of both steps instead of growing a
// second, subtly different one. That mattered enough to export: the egress
// proxy's secret-substitution allow-list is a separate list with the same
// semantics, and two matchers for one concept is how an allow-list ends up
// admitting a host the operator never wrote down.
func MatchOne(pattern, host string) bool {
	if strings.HasPrefix(pattern, "*.") {
		return strings.HasSuffix(host, pattern[1:]) && len(host) > len(pattern)-1
	}
	return host == pattern
}

// ViaUpstream reports whether a proxied connection to host leaves through the
// residential upstream. An unnamed connection (no SNI, no Host) goes through it
// too: only a named host can match a bypass entry.
func (p *Policy) ViaUpstream(host string) bool {
	if p == nil || !p.Upstream {
		return false
	}
	h := NormalizeHost(host)
	for _, d := range p.Bypass {
		if h != "" && MatchOne(d, h) {
			return false
		}
	}
	return true
}

// exactRule returns the rule declared for exactly host.
func (p *Policy) exactRule(host string) (Rule, bool) {
	h := NormalizeHost(host)
	for _, r := range p.Rules {
		if !strings.HasPrefix(r.Host, "*.") && r.Host == h {
			return r, true
		}
	}
	return Rule{}, false
}

// ExactRuleFor returns the headers on a rule declared for exactly host, or nil.
// Secret arming uses this stricter lookup so a wildcard transform can never be
// mistaken for an exact credential-destination grant.
func (p *Policy) ExactRuleFor(host string) map[string]string {
	r, _ := p.exactRule(host)
	return r.Headers
}

// ExactSubstituteFor returns the placeholder-substitution header names granted
// for exactly host, or nil. Only exact rules can carry them (Parse refuses a
// wildcard), so there is no wildcard fallback to mirror RuleFor's.
func (p *Policy) ExactSubstituteFor(host string) []string {
	r, _ := p.exactRule(host)
	return r.Substitute
}

// RuleFor returns the headers to inject for host, or nil. An exact rule wins
// over wildcard rules regardless of declaration order, and whenever there is
// one: also when it sets no header (a substitute-only grant), so a wildcard's
// static header is never written over the header a guest put its placeholder
// in for that host.
func (p *Policy) RuleFor(host string) map[string]string {
	if r, ok := p.exactRule(host); ok {
		return r.Headers
	}
	h := NormalizeHost(host)
	for _, r := range p.Rules {
		if strings.HasPrefix(r.Host, "*.") && MatchOne(r.Host, h) {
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
// Precedence follows the control plane's contract exactly: an explicit address
// allow wins; an explicit address deny wins over a domain grant; a domain grant
// punches through only the catch-all default deny; and an otherwise unmatched
// destination is allowed (absent policy, egress is open).
//
// The domain branch returns VerdictAllowByDomain rather than a plain allow on
// purpose. A guest controls BOTH the address it dials and the name it claims,
// so "SNI says google.com" is not evidence that the destination IS google.com —
// a hostile guest could point any address at an allowed name and walk straight
// through a domain allow-list. The proxy closes that by resolving the name
// itself and dialing the result, so claiming google.com gets you google.com.
func (p *Policy) Decide(host string, dst netip.Addr) Verdict {
	dst = canonical(dst)
	for _, a := range p.Allow {
		if a.Contains(dst) {
			return VerdictAllowByCIDR
		}
	}
	for _, d := range p.Deny {
		if d.Bits() != 0 && d.Contains(dst) {
			return VerdictDeny
		}
	}
	if host != "" && p.MatchDomain(host) {
		return VerdictAllowByDomain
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
func (p *Policy) FilterRules() [][]string { return p.FilterRulesLogged("") }

// DropLogGroup is the NFLOG group the per-sandbox chains copy dropped packets
// to. The host agent is its only listener (cmd/host-agent/egressblocked.go).
const DropLogGroup = 4210

// DropLogRule is the statement that copies a packet about to be dropped to the
// host agent: at most 10 a second (burst 20) per rule, so a flood costs the
// host a fixed amount whatever the guest sends. `log` is not a verdict; the
// drop that follows it still runs for every packet.
func DropLogRule(prefix string) []string {
	return []string{"limit", "rate", "10/second", "burst", "20", "packets",
		"log", "group", fmt.Sprint(DropLogGroup), "prefix", fmt.Sprintf("%q", prefix)}
}

// FilterRulesLogged is FilterRules with each deny drop preceded by a
// DropLogRule carrying logPrefix. An empty prefix adds no log rule (no
// listener on this host).
func (p *Policy) FilterRulesLogged(logPrefix string) [][]string {
	rules := [][]string{
		{"ip", "daddr", BridgeSubnet.String(), "drop"},
	}
	// Under an upstream only TCP :80/:443 is re-originated from the residential
	// address. UDP would leave from the host's own address: QUIC (HTTP/3) and
	// WebRTC STUN are exactly how a site learns the real IP behind a proxy.
	// Dropping it makes browsers fall back to TCP. DNS stays open.
	if p.Upstream {
		rules = append(rules, []string{"udp", "dport", "!=", "53", "drop"})
	}
	// DNS carve-out, port 53 only. Domain filtering runs under default-deny, so
	// without this the resolver is unreachable and no allowed domain could ever
	// be looked up. Scoped to :53 rather than the whole address (which is what
	// a blanket /32 allow would do) so it cannot double as a DNS-over-HTTPS
	// tunnel to the same host on :443.
	// Under default-deny :53 never reaches this chain: it is redirected to the
	// host resolver (DNSRedirectRules), and an accept here would only reopen
	// the resolvers as a tunnel if that redirect were ever missing.
	for _, d := range p.dnsRaw {
		if p.defaultDeny() {
			break
		}
		rules = append(rules,
			[]string{"ip", "daddr", d, "udp", "dport", "53", "accept"},
			[]string{"ip", "daddr", d, "tcp", "dport", "53", "accept"},
		)
	}
	for _, a := range p.allowRaw {
		rules = append(rules, []string{"ip", "daddr", a, "accept"})
	}
	for _, d := range p.denyRaw {
		if logPrefix != "" {
			rules = append(rules, append([]string{"ip", "daddr", d}, DropLogRule(logPrefix)...))
		}
		rules = append(rules, []string{"ip", "daddr", d, "drop"})
	}
	// Terminal verdict. Explicit rather than falling through to the generic
	// forward chain so the chain's meaning is readable in `nft list ruleset`
	// without knowing what follows the jump.
	//
	// WebOnly ends in a drop instead. Its :80/:443 never reach this chain (the
	// nat redirect takes them to the proxy first, see RedirectRules), and DNS
	// to its resolvers was accepted above, so what is left is TCP to any other
	// port, ICMP and DNS to other resolvers: all of it would leave from this
	// host's address, around the upstream. Parse refuses an address allow with
	// it, so nothing above reopens another port.
	if p.WebOnly {
		if logPrefix != "" {
			rules = append(rules, DropLogRule(logPrefix))
		}
		return append(rules, []string{"drop"})
	}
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

// DNSRedirectRules returns the nat prerouting rules that send every DNS query
// of this sandbox, to any address, to the host resolver on dnsPort, or nil
// when the policy is not default-deny. A default-deny policy grants names only
// through its domain allow-list, and the host resolver is what enforces that
// for DNS: it answers allow-listed names and refuses every other one, so a
// query to 1.1.1.1, 8.8.8.8 or a resolver of the guest's choosing carries no
// data out (no tunnel). An open or deny-list policy restricts no name, so its
// DNS is left alone.
func (p *Policy) DNSRedirectRules(vmIP string, dnsPort int) [][]string {
	if !p.defaultDeny() {
		return nil
	}
	return [][]string{
		{"ip", "saddr", vmIP, "udp", "dport", "53", "redirect", "to", fmt.Sprintf(":%d", dnsPort)},
		{"ip", "saddr", vmIP, "tcp", "dport", "53", "redirect", "to", fmt.Sprintf(":%d", dnsPort)},
	}
}

// FingerprintHash is the only form of the fingerprint that may be logged,
// stored, or sent anywhere.
//
// Fingerprint() embeds every transform header VALUE verbatim (see below). Under
// org-secrets those values carry the substitution placeholder rather than the
// credential itself, so today the raw string is not a disclosure — but "today"
// is doing all the work in that sentence, and a fingerprint is exactly the kind
// of opaque-looking blob that gets dropped into a log line years later by
// someone who never read this file. The hash compares identically for the one
// thing a fingerprint is for (did the policy change?) and discloses nothing, so
// there is no reason for a caller to ever want the other one.
func (p *Policy) FingerprintHash() string {
	sum := sha256.Sum256([]byte(p.Fingerprint()))
	return hex.EncodeToString(sum[:])
}

// Fingerprint is a stable string identifying an installed policy, used to skip
// redundant re-applies and to log what changed.
//
// NOT for logging: it contains header values. Use FingerprintHash.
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
		entry := r.Host + "[" + strings.Join(parts, "|") + "]"
		// Substitute is part of what the policy enforces (it decides which
		// hosts are terminated and where a credential may land), so a change to
		// it alone must read as a changed policy and be re-applied. Appended
		// only when present: a rule without it must fingerprint exactly as it
		// did before the field existed, or every host roll would re-apply every
		// sandbox's policy and tear down its live connections.
		if len(r.Substitute) > 0 {
			entry += "{" + strings.Join(r.Substitute, ",") + "}"
		}
		rs = append(rs, entry)
	}
	w("r=", rs)
	w("b=", p.Bypass)
	fmt.Fprintf(&b, "u=%v;p=%v", p.Upstream, p.Proxy)
	// Only when set, so every policy without it fingerprints exactly as before
	// the field existed.
	if p.WebOnly {
		b.WriteString(";w=true")
	}
	return b.String()
}

// NeedsCA reports whether this policy requires an MITM certificate authority in
// the guest's trust store. True only when a transform must be applied to
// HTTPS — header injection into TLS is impossible without terminating it.
// A policy that only filters domains never needs one: SNI is readable without
// decrypting anything, so those connections are spliced untouched.
func (p *Policy) NeedsCA() bool { return len(p.Rules) > 0 }
