// Package netguard builds the always-on metadata / link-local guard rule set
// for the sandbox forward path.
//
// It is deliberately PURE: no exec, no nftables, no root, no OS-specific
// syscalls. Everything that decides WHAT gets programmed lives here so it can
// be unit-tested natively on any platform; the code that actually shells out to
// nft lives in the host-agent (cmd/host-agent/egress.go) and is Linux-only.
//
// Why the guard exists: the per-sandbox egress chains are opt-in AND match on
// `ip saddr`, so a guest that spoofs its source address evades its own policy.
// The guard is a second base chain on the forward hook at priority -10, so it
// runs before the priority-0 forward chain regardless of insert order, and
// every rule matches on DESTINATION only, which a guest cannot spoof.
package netguard

import (
	"net"
	"regexp"
	"strings"
)

// ChainName is the nft chain the guard rules live in (table inet
// platinum_filter).
const ChainName = "guard"

// Priority is the base-chain priority. Lower than the 0 used by the forward
// chain, so the guard is always evaluated first.
const Priority = -10

// ModeReject is the default: it blocks and answers at once with ICMP port
// unreachable, so a tenant SDK probing a metadata address (boto3's credential
// chain, the GCP client) fails in microseconds instead of waiting out its
// connect timeout, and enforcing adds no start-up latency to a guest. ModeDrop
// blocks by discarding. ModeCounter observes without blocking (rules carry a
// counter and no verdict, so traffic falls through to the chain's accept
// policy); it is an explicit operator opt-out, never a fallback.
const (
	ModeCounter = "counter"
	ModeDrop    = "drop"
	ModeReject  = "reject"
)

// AlwaysOn is the fixed destination set, in emission order. Every entry is a
// well-known cloud metadata / link-local destination that a sandbox has no
// legitimate reason to reach.
var AlwaysOn = [][2]string{
	{"ip", "169.254.0.0/16"},  // IPv4 link-local: 169.254.169.254 (AWS/GCP/Azure/DO), 169.254.42.42 (Scaleway)
	{"ip6", "fe80::/10"},      // IPv6 link-local
	{"ip6", "64:ff9b::/96"},   // NAT64 embedding of 169.254.169.254
	{"ip6", "2002:a9fe::/32"}, // 6to4 embedding of 169.254.0.0/16
	{"ip6", "fd00:ec2::/64"},  // AWS IMDSv6
	{"ip", "192.0.0.192/32"},  // Oracle metadata (IETF special-use, safe to blackhole)
	{"ip", "127.0.0.0/8"},     // loopback, must never be forwarded
}

// GuestPrefix6 is the /64 every guest's IPv6 address lives in. It is
// l2iso.GuestPrefix6 (a test holds the two equal); copied here so this
// package stays free of the nftables plumbing.
const GuestPrefix6 = "fd11:17ec:184c::/64"

// SMTPPort is the mail-relay port a sandbox may not open a connection to.
//
// Public sign-ups get a running microVM, and any host whose provider does not
// filter outbound :25 (on 2026-11-15 the US host and the fast host connected to
// aspmx.l.google.com:25; Scaleway's EU hosts did not) turns a free account into
// a spam relay on the HOST's address: one listing on a blocklist and every
// tenant on that host loses mail delivery, and the provider's abuse desk
// null-routes the box. Same default as AWS, GCP and Azure. Submission ports 465
// and 587 stay open: they are authenticated, so the relay a guest logs in to
// answers for what it sends.
const SMTPPort = "25"

var (
	v4CidrRe  = regexp.MustCompile(`^[0-9./]+$`)
	v6CidrRe  = regexp.MustCompile(`^[0-9a-fA-F:/]+$`)
	counterRe = regexp.MustCompile(`counter packets [0-9]+ bytes [0-9]+`)
)

// NormalizeMode maps an operator-supplied mode string onto ModeCounter,
// ModeDrop or ModeReject. Empty is ModeReject. Anything unrecognised is
// ModeReject too (a typo must not open the guard), and ok is false so the
// caller can log it once.
func NormalizeMode(s string) (mode string, ok bool) {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case ModeDrop:
		return ModeDrop, true
	case ModeCounter:
		return ModeCounter, true
	case "", ModeReject:
		return ModeReject, true
	default:
		return ModeReject, false
	}
}

// ParseCIDRList splits a comma-separated operator list. Blank entries are
// dropped; nothing is validated here (see Rules).
func ParseCIDRList(raw string) []string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil
	}
	var out []string
	for _, p := range strings.Split(raw, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

// Rules builds the guard chain's rule set. Each returned slice is the argv
// TAIL, i.e. everything after `nft add rule inet platinum_filter guard`.
// Entries of extra that do not validate are returned in skipped and left out of
// rules: one bad operator entry must never take the whole guard down.
//
// sandboxSubnet is the IPv4 CIDR operator extras are source-qualified with, so
// a broad entry cannot black-hole host-transited traffic.
//
// Order matters:
//  1. the always-on destination rules, then (smtp) the guest :25 refusals;
//  2. ct state established,related accept, placed AFTER the always-on rules (so
//     an already-established metadata flow is still killed) and BEFORE the
//     operator extras (so a future DNAT'd inbound reply into an operator-blocked
//     CIDR is not black-holed at priority -10 before the established-accept in
//     the priority-0 forward chain can save it);
//  3. the operator extras.
//
// smtp adds the two guest :25 refusals (SMTPPort). They are source-qualified
// with the sandbox subnets, i.e. exactly the traffic the host masquerades out
// its own address, so an inbound connection a tenant exposes to a mail server
// in its box (DNAT'd, its source is the client) is untouched. They sit before
// the established accept so a flow open at rollout is cut too, and they reject
// with a TCP reset whatever the guard mode: a guest's mailer fails at once
// instead of waiting out a connect timeout, and the metadata mode (an operator
// opt-out for link-local) never opens mail relay by accident.
func Rules(mode, sandboxSubnet string, extra []string, smtp bool) (rules [][]string, skipped []string) {
	// The verdict tokens per family. A reject is spelled out exactly as nft
	// prints it back (`reject` alone is listed as `reject with icmp
	// port-unreachable` / `... icmpv6 ...`), so the periodic read-back compares
	// equal and never rebuilds the chain.
	verdict := func(family string) []string {
		switch mode {
		case ModeDrop:
			return []string{"drop"}
		case ModeReject:
			if family == "ip6" {
				return []string{"reject", "with", "icmpv6", "port-unreachable"}
			}
			return []string{"reject", "with", "icmp", "port-unreachable"}
		}
		return nil
	}
	// A counter on EVERY rule is mandatory: it is the only way to tell whether
	// the guard has ever fired, and it is how the counter-first rollout stage
	// is read.
	emit := func(head ...string) []string {
		v := verdict(head[0])
		r := make([]string, 0, len(head)+1+len(v))
		r = append(r, head...)
		r = append(r, "counter")
		return append(r, v...)
	}

	rules = make([][]string, 0, len(AlwaysOn)+3+len(extra))
	for _, d := range AlwaysOn {
		rules = append(rules, emit(d[0], "daddr", d[1]))
	}
	if smtp {
		rules = append(rules, SMTPRules(sandboxSubnet)...)
	}
	rules = append(rules, []string{"ct", "state", "established,related", "accept"})

	for _, cidr := range extra {
		fam, ok := ValidCIDR(cidr)
		if !ok {
			skipped = append(skipped, cidr)
			continue
		}
		if fam == "ip" {
			rules = append(rules, emit("ip", "saddr", sandboxSubnet, "ip", "daddr", cidr))
		} else {
			// Guests have no IPv6 route today (the masquerade is v4-only) and
			// there is no IPv6 sandbox subnet to source-qualify against, so an
			// IPv6 extra is destination-only. Forward hook only, so it still
			// cannot affect host-originated traffic.
			rules = append(rules, emit("ip6", "daddr", cidr))
		}
	}
	return rules, skipped
}

// SMTPRules refuses a guest's connections to SMTPPort, IPv4 and IPv6, with a
// TCP reset. See Rules for where they sit and why.
func SMTPRules(sandboxSubnet string) [][]string {
	reset := []string{"counter", "reject", "with", "tcp", "reset"}
	return [][]string{
		append([]string{"ip", "saddr", sandboxSubnet, "tcp", "dport", SMTPPort}, reset...),
		append([]string{"ip6", "saddr", GuestPrefix6, "tcp", "dport", SMTPPort}, reset...),
	}
}

// ValidCIDR reports the address family ("ip"/"ip6") of an operator-supplied
// CIDR and whether it is safe to splice into an nft command line.
//
// nft joins its argv into one buffer and re-parses it, so a value carrying a
// space or a `;` executes additional statements AS ROOT. Same three-axis
// reasoning as apps/api/src/api/egressCidr.ts: parse it, character-class it,
// and require it canonical (no host bits, which nft would silently rewrite).
func ValidCIDR(cidr string) (string, bool) {
	if cidr == "" || strings.ContainsAny(cidr, " \t\r\n;{}\"'\\`$&|<>()*?!#") {
		return "", false
	}
	ip, ipnet, err := net.ParseCIDR(cidr)
	if err != nil || ipnet == nil {
		return "", false
	}
	if !ip.Equal(ipnet.IP) {
		return "", false
	}
	if ip.To4() != nil {
		if !v4CidrRe.MatchString(cidr) {
			return "", false
		}
		return "ip", true
	}
	if !v6CidrRe.MatchString(cidr) {
		return "", false
	}
	return "ip6", true
}

// NormalizeRule makes a rule nft printed back comparable to a rule we built.
// nft rewrites what it echoes: counters gain live packet/byte values, /32 and
// /128 prefixes are dropped, set braces and whitespace are re-flowed. Both
// sides go through this so steady state compares equal and the periodic
// re-apply is a no-op instead of a flush-and-rebuild every 60s (which would
// leave a real window, every minute, with no guard installed).
func NormalizeRule(s string) string {
	if i := strings.Index(s, "# handle "); i >= 0 {
		s = s[:i]
	}
	s = counterRe.ReplaceAllString(s, "counter")
	s = strings.NewReplacer("{", "", "}", "").Replace(s)
	// nft prints anonymous sets as "{ established, related }"; we build them as
	// "established,related". Collapse the padding around commas so both spell
	// the same thing.
	for _, pad := range []string{" ,", ", "} {
		for strings.Contains(s, pad) {
			s = strings.ReplaceAll(s, pad, ",")
		}
	}
	fields := strings.Fields(s)
	for i, f := range fields {
		f = strings.TrimSuffix(f, ",")
		f = strings.TrimSuffix(f, "/32")
		f = strings.TrimSuffix(f, "/128")
		fields[i] = f
	}
	return strings.Join(fields, " ")
}

// NormalizeRules is NormalizeRule over a built rule set.
func NormalizeRules(rules [][]string) []string {
	out := make([]string, len(rules))
	for i, r := range rules {
		out[i] = NormalizeRule(strings.Join(r, " "))
	}
	return out
}

// Document renders the guard chain as a standalone nft document, the same rule
// set Rules() produces. It exists so CI can feed the exact ruleset to
// `nft --check -f -` on a Linux runner: that is the only thing that proves nft
// accepts a second forward base chain at this priority in the same table.
// The host-agent itself programs rules one at a time (see egress.go) so it can
// do list-compare-repair instead of a flush-rebuild.
func Document(mode, sandboxSubnet string, extra []string, smtp bool) string {
	rules, _ := Rules(mode, sandboxSubnet, extra, smtp)
	var b strings.Builder
	b.WriteString("table inet platinum_filter {\n")
	b.WriteString("\tchain " + ChainName + " {\n")
	b.WriteString("\t\ttype filter hook forward priority -10; policy accept;\n")
	for _, r := range rules {
		b.WriteString("\t\t" + strings.Join(r, " ") + "\n")
	}
	b.WriteString("\t}\n}\n")
	return b.String()
}
