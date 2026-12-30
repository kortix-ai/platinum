package l2iso

// Guest-to-host INPUT isolation.
//
// Everything else in this package is about traffic a guest sends THROUGH the
// host (to a neighbour, to the internet). This file is about traffic a guest
// sends TO the host. A packet from a guest addressed to any of the host's own
// addresses (the bridge gateway 10.42.0.1, the public address, the tailnet
// address, a private VPC address) is delivered locally: it takes the INPUT
// hook, and none of the forward-hook layers above ever see it.
//
// Before this chain existed nothing on that hook distinguished a guest from the
// internet, and on a host without the 01-bootstrap.sh input chain (every host
// built by host-install.sh, and the hosts that inherited only the agent's own
// tables) the input policy was accept: a guest could open a TCP connection to
// ANY port the host listens on, including ones bound only to the bridge or to
// a private interface. Measured on a real host on 2026-10-14: a listener on
// 10.42.0.1:7470 answered a sandbox in ~10 ms, and node exporter (:9100), the
// edge, Postgres-on-a-private-address and the agent's own ports were all in
// reach the same way.
//
// pt_guest_in is a base chain on the input hook that applies ONLY to packets
// arriving on a guest interface (iifname "pt-*": the bridge pt-br0 and every
// TAP), accepts the short list of things a guest legitimately needs from its
// host, and drops the rest. Every entry of that list is pinned to the code
// that needs it (GuestInputRules), so a new host-local service a guest must
// reach is a deliberate change here, not an accident of what happens to be
// listening.
//
// It is a base chain of its own, not rules in the bootstrap `input` chain,
// for the same reason pt_xtenant is: it has to exist on every host regardless
// of how the host was built, and a base chain's drop is final no matter what
// any other input chain (bootstrap's, Tailscale's ts-input, iptables-nft's)
// later accepts. An accept here only ends THIS chain: the packet still has to
// get through every other input chain, so nothing this chain allows can open a
// port another layer has shut.

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"sort"
	"strconv"
	"strings"
)

const (
	// GuestInputChain lives in inet platinum_filter, next to pt_xtenant and the
	// guard. "input" is taken by the 01-bootstrap.sh chain.
	GuestInputChain = "pt_guest_in"
	// GuestInputPriority runs ahead of the bootstrap input chain (0), Tailscale's
	// ts-input (0) and the pt_meter input chain (50, "security"), so a packet
	// this chain drops is never counted as billable proxy egress.
	GuestInputPriority = -10
	// CounterGuestInput counts guest packets to the host that matched nothing on
	// the allowlist: in enforce mode the drops, in audit mode what WOULD have
	// been dropped. Never deleted or reset, like every named counter here.
	CounterGuestInput = "c_guest_in"

	// GatewayIP4 is the host's address on the bridge (03-network.sh HOST_IP,
	// host-agent hostGwIP), the guests' IPv4 next hop.
	GatewayIP4 = "10.42.0.1"
	// BridgeSubnet4 is the guest segment (03-network.sh SUBNET).
	BridgeSubnet4 = "10.42.0.0/16"
	// BuildVMNet4 is where the VMs of template builds have their address
	// (cmd/host-agent/build_vm_net.go). No sandbox ever has one of these.
	BuildVMNet4 = "10.42.0.128/25"

	guestInputCommentPrefix = "pt-gin "
)

// NonPublicNets4 / NonPublicNets6 are the destinations the public-edge
// exception (GuestInputRules rule 7) never covers: every address range that is
// not reachable from the internet, so no host service bound to one is "public"
// by construction. IPv4: RFC 1918 (10/8, which contains the guest segment
// BridgeSubnet4; 172.16/12; 192.168/16), CGNAT 100.64/10 (the tailnet and other
// overlays), loopback 127/8 and link-local 169.254/16 (cloud metadata lives
// there). IPv6: unique-local fc00::/7 (the guest segment GatewayIP6 and the
// tailnet), link-local fe80::/10 and loopback ::1.
//
// The edge is still reachable where it has to be. A guest reaches a preview URL
// or a direct TCP exposure by its DNS name, which resolves to a host's public
// address. When that host is its own, the packet is addressed to a public
// address the host holds and takes this chain: allowed. When the host only sits
// behind 1:1 NAT (a cloud VM whose interface carries a private address), the
// public address is not local, so the packet is forwarded out the uplink and any
// hairpinned return arrives on the uplink, not a pt-* interface: out of scope.
// What this closes is a guest dialling a host listener on :80/:443/the direct
// range that is bound to a PRIVATE address (a VPC interface, a LAN, loopback via
// a martian route), which the internet cannot reach and so is not the edge.
//
// The elements must not overlap: an anonymous interval set rejects overlapping
// ranges, which is why 10.42.0.0/16 is not listed next to 10.0.0.0/8.
const (
	NonPublicNets4 = "{ 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16 }"
	NonPublicNets6 = "{ ::1, fc00::/7, fe80::/10 }"
)

// DefaultDirectTCPRange is the direct TCP exposure range the edge listens in
// when PT_TCP_PORT_RANGE is unset (infra/scripts/ensure-direct-tcp-firewall.sh).
const DefaultDirectTCPRange = "20000-29999"

// GuestInput is everything the guest-input chain is built from. The port
// numbers the agent itself serves are passed in by the caller, which owns them
// (cmd/host-agent proxyPort / cellS3Port), so a port can never move in one
// place and not the other.
type GuestInput struct {
	// Mode: ModeEnforce drops, ModeAudit only counts (ParseGuestInputMode).
	Mode Mode
	// ProxyPort is the egress proxy (cmd/host-agent/egressproxy.go). A guest
	// never dials it: a domain-policy sandbox's :80/:443 is REDIRECTed there in
	// table ip platinum_egress, so it is accepted only for connections that
	// were destination-NATed on the way in.
	ProxyPort int
	// DNSPort is the host resolver for default-deny sandboxes
	// (cmd/host-agent/egressdns.go). Like ProxyPort it is never dialed: such a
	// sandbox's :53 is REDIRECTed there, so it is accepted only for
	// destination-NATed packets, UDP and TCP.
	DNSPort int
	// CellS3Port is the cell runner S3 gateway (cmd/host-agent/cell_s3_forward.go),
	// which a cell guest is configured to dial directly at GatewayIP4.
	CellS3Port int
	// EdgeTCP is the host's public edge: the ports a guest reaches when it
	// resolves a preview URL or a direct TCP exposure that is served by its own
	// host (a hairpin). The internet reaches the same listeners, so allowing a
	// guest to adds nothing a remote client lacks. Accepted only on the host's
	// public addresses (not NonPublicNets4/6).
	EdgeTCP []string
	// ExtraTCP is the operator escape hatch (PT_GUEST_HOST_TCP_PORTS): ports of
	// deliberate host-local services offered to guests, e.g. a colocated CI
	// cache or registry mirror on 10.42.0.1. Empty by default.
	ExtraTCP []string
	// BuildVMMirrorPort is the host's Docker Hub mirror (infra/registry-mirror), when the
	// VMs of builds may pull from it: the one thing they reach on their host. 0 is none.
	BuildVMMirrorPort int
}

// ParseGuestInputMode maps PT_GUEST_INPUT onto a Mode.
//
// UNSET is ENFORCE here, unlike PT_L2_ISOLATION. Anti-spoof could blackhole a
// running guest the agent had not re-adopted, which is why it lands in audit.
// This chain cannot: it never looks at a guest's addresses, only at what the
// guest asks the HOST for, and every flow a guest needs from its host is on the
// allowlist. Audit is the break-glass, not the default. An unrecognised value
// is enforce with ok=false so the caller warns; a typo must not silently open
// the host.
func ParseGuestInputMode(s string) (Mode, bool) {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "", string(ModeEnforce):
		return ModeEnforce, true
	case string(ModeAudit):
		return ModeAudit, true
	default:
		return ModeEnforce, false
	}
}

// ParsePortList splits a comma-separated list of TCP ports and port ranges
// ("7470, 5000, 9000-9010"). Every element that survives is canonical decimal
// ("N" or "A-B", 1 <= A <= B <= 65535) and safe to splice into an nft command;
// anything else is returned in skipped and left out. One bad operator entry must
// never take the whole chain down, and nft re-parses its argv, so a value with
// a space or a `;` would otherwise run extra statements as root.
//
// The result is sorted and de-duplicated so the rule text, and therefore the
// generation tag, does not depend on how the operator happened to order it.
func ParsePortList(raw string) (ports, skipped []string) {
	seen := map[string]bool{}
	type pr struct{ lo, hi int }
	var got []pr
	for _, p := range strings.Split(raw, ",") {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		lo, hi, ok := parsePortRange(p)
		if !ok {
			skipped = append(skipped, p)
			continue
		}
		key := strconv.Itoa(lo) + "-" + strconv.Itoa(hi)
		if seen[key] {
			continue
		}
		seen[key] = true
		got = append(got, pr{lo, hi})
	}
	sort.Slice(got, func(i, j int) bool {
		if got[i].lo != got[j].lo {
			return got[i].lo < got[j].lo
		}
		return got[i].hi < got[j].hi
	})
	for _, r := range got {
		if r.lo == r.hi {
			ports = append(ports, strconv.Itoa(r.lo))
		} else {
			ports = append(ports, strconv.Itoa(r.lo)+"-"+strconv.Itoa(r.hi))
		}
	}
	return ports, skipped
}

func parsePortRange(s string) (lo, hi int, ok bool) {
	a, b, isRange := strings.Cut(s, "-")
	if !isRange {
		b = a
	}
	lo, ok1 := parsePort(a)
	hi, ok2 := parsePort(b)
	if !ok1 || !ok2 || lo > hi {
		return 0, 0, false
	}
	return lo, hi, true
}

func parsePort(s string) (int, bool) {
	if s == "" || len(s) > 5 {
		return 0, false
	}
	for _, c := range s {
		if c < '0' || c > '9' {
			return 0, false
		}
	}
	n, err := strconv.Atoi(s)
	if err != nil || n < 1 || n > 65535 {
		return 0, false
	}
	return n, true
}

// GuestInputRules returns the rules of pt_guest_in, i.e. everything after
// `add rule inet platinum_filter pt_guest_in`, WITHOUT their comment. Order is
// the mechanism: the chain's policy is accept, so every allow precedes the
// final drop, and the first rule takes everything that did not come from a
// guest out of scope.
//
// The allowlist, and where each entry comes from:
//
//  1. Anything not arriving on a guest interface: not this chain's business.
//  2. Established / related: replies to connections the HOST opened to a guest
//     (the edge proxying a preview or a direct TCP exposure, the agent's own
//     probes) and the ICMP errors that belong to them.
//  3. ICMP echo request: pt-ka and the python fallback (host-agent
//     startGuestNetKeepalive, snapshot.go) ping the gateway ~50/s after every
//     memory restore to work around CH's missed virtio-net RX interrupt;
//     dropping them would bring back the post-restore RX stall.
//     Then the host's Docker Hub mirror for a build's VM, where it has one, only at
//     the gateway's address: it answers pulls of public images and nothing else.
//     Then the rest from a build's VM, dropped unless audit: a build has no other
//     business with its host, the public edge included, as one that runs on the
//     host has not (pt_build_out). IPv4 is all a build VM may send.
//  4. ICMPv6 neighbour solicitation / advertisement and echo request: a guest
//     with IPv6 (pt_ip6/pt_gw6, l2iso.GatewayIP6) has to resolve its gateway.
//     ND is not tracked by conntrack, so rule 2 does not cover it. Also the
//     link-local housekeeping every IPv6 stack sends on its own at boot and on
//     every group join: router solicitation and MLD / MLDv2 listener reports.
//     Nothing on the host answers them (it sends no RAs and is no multicast
//     router), but counting them would bury real hits under audit-mode noise.
//  5. The egress proxy port, only on the gateway and only for connections that
//     were destination-NATed, i.e. a domain-policy sandbox's :80/:443 that
//     table ip platinum_egress REDIRECTed there. Nothing dials it directly.
//     (pt_meter's ptm_in counts this same flow, after this chain.)
//     The host resolver port (DNSPort) is accepted the same way, UDP and TCP:
//     a default-deny sandbox's :53 is REDIRECTed there.
//  6. The cell S3 gateway port on the gateway, which a cell runner is given
//     as CELLD_ENDPOINT / S3_ENDPOINT (cell_s3_forward.go cellS3GuestEnv).
//  7. The public edge (EdgeTCP), only on the host's PUBLIC addresses (never
//     NonPublicNets4/6: the guest segment, the tailnet, private, loopback,
//     link-local), so a guest can reach a preview URL or direct TCP exposure
//     served by its own host the way the internet does, and nothing more.
//  8. Operator-declared host-local services (ExtraTCP), on any host address.
//  9. Everything else from a guest: counted, and dropped unless audit.
//
// Not on the list, deliberately: DHCP (guests are configured statically on the
// kernel command line, pt_ip/pt_gw), DNS other than the redirected host
// resolver (a sandbox that is not default-deny resolves through the public
// resolvers in its own /etc/resolv.conf, which is forwarded traffic, never
// input; the host's own resolver listens on 127.0.0.53 only), and vsock, which
// is not IP.
func GuestInputRules(g GuestInput) []string {
	var rules []string
	add := func(f string, a ...any) { rules = append(rules, fmt.Sprintf(f, a...)) }
	add("iifname != %q accept", TapPrefix)
	add("ct state established,related accept")
	add("icmp type echo-request accept")
	refuse := "counter name " + CounterGuestInput
	if g.Mode != ModeAudit {
		refuse += " drop"
	}
	if g.BuildVMMirrorPort > 0 {
		add("ip saddr %s ip daddr %s tcp dport %d accept", BuildVMNet4, GatewayIP4, g.BuildVMMirrorPort)
	}
	add("ip saddr %s %s", BuildVMNet4, refuse)
	add("icmpv6 type { echo-request, nd-router-solicit, nd-neighbor-solicit, nd-neighbor-advert, mld-listener-report, mld2-listener-report } accept")
	if g.ProxyPort > 0 {
		add("ip daddr %s tcp dport %d ct status dnat accept", GatewayIP4, g.ProxyPort)
	}
	if g.DNSPort > 0 {
		add("ip daddr %s meta l4proto { tcp, udp } th dport %d ct status dnat accept", GatewayIP4, g.DNSPort)
	}
	if g.CellS3Port > 0 {
		add("ip daddr %s tcp dport %d accept", GatewayIP4, g.CellS3Port)
	}
	if len(g.EdgeTCP) > 0 {
		set := portSet(g.EdgeTCP)
		add("ip daddr != %s tcp dport %s accept", NonPublicNets4, set)
		add("ip6 daddr != %s tcp dport %s accept", NonPublicNets6, set)
	}
	if len(g.ExtraTCP) > 0 {
		add("tcp dport %s accept", portSet(g.ExtraTCP))
	}
	add("%s", refuse)
	return rules
}

func portSet(ports []string) string {
	if len(ports) == 1 {
		return ports[0]
	}
	return "{ " + strings.Join(ports, ", ") + " }"
}

// GuestInputTag is the comment carried by every rule of one generation of the
// chain: a hash of the exact rule text. A new agent, a mode switch or a changed
// operator port list changes it, so verification fails and the whole chain is
// replaced in one transaction.
func GuestInputTag(rules []string) string {
	sum := sha256.Sum256([]byte(strings.Join(rules, "\n")))
	return guestInputCommentPrefix + hex.EncodeToString(sum[:4])
}

// GuestInputRuleset installs pt_guest_in as one `nft -f -` script. `add table`
// and `add counter` are idempotent and leave everything else in platinum_filter
// (the forward chain, the guard, pt_xtenant, every per-sandbox chain, the named
// counter's value) untouched. The flush shares the transaction with the re-add,
// so there is no window in which the chain is half-populated.
func GuestInputRuleset(g GuestInput) string {
	var b strings.Builder
	p := func(f string, a ...any) { fmt.Fprintf(&b, f+"\n", a...) }
	p("add table inet %s", FilterTable)
	p("add counter inet %s %s", FilterTable, CounterGuestInput)
	p("add chain inet %s %s { type filter hook input priority %d ; policy accept ; }",
		FilterTable, GuestInputChain, GuestInputPriority)
	p("flush chain inet %s %s", FilterTable, GuestInputChain)
	rules := GuestInputRules(g)
	tag := GuestInputTag(rules)
	for _, r := range rules {
		p("add rule inet %s %s %s comment %q", FilterTable, GuestInputChain, r, tag)
	}
	return b.String()
}

// VerifyGuestInput reports whether pt_guest_in is present and holds exactly the
// generation g produces. In enforce mode it also reads the meaning, not just the
// tag: the chain has to end in a drop.
func VerifyGuestInput(d *Doc, g GuestInput) error {
	hook, prio, exists, isBase := d.chainSpec(GuestInputChain)
	if !exists {
		return fmt.Errorf("chain inet %s %s missing", FilterTable, GuestInputChain)
	}
	if !isBase || hook != "input" || prio != GuestInputPriority {
		return fmt.Errorf("chain inet %s %s is not a base chain on input priority %d", FilterTable, GuestInputChain, GuestInputPriority)
	}
	if g.Mode != ModeAudit && !d.hasDropRule(GuestInputChain) {
		return fmt.Errorf("chain inet %s %s has no guest-to-host drop", FilterTable, GuestInputChain)
	}
	if err := d.verifyTaggedPrefix(GuestInputChain, guestInputCommentPrefix, GuestInputRules(g), GuestInputTag); err != nil {
		return fmt.Errorf("chain inet %s %s: %w", FilterTable, GuestInputChain, err)
	}
	if n := d.RuleCount(GuestInputChain); n != len(GuestInputRules(g)) {
		return fmt.Errorf("chain inet %s %s holds %d rules, want %d (an untagged rule was added)", FilterTable, GuestInputChain, n, len(GuestInputRules(g)))
	}
	return nil
}

// GuestInputChainNeedsRebuild reports whether pt_guest_in exists with the wrong
// spec, which `add chain` would refuse to correct.
func GuestInputChainNeedsRebuild(d *Doc) bool {
	hook, prio, exists, isBase := d.chainSpec(GuestInputChain)
	return exists && (!isBase || hook != "input" || prio != GuestInputPriority)
}

// GuestInputDocument renders the chain as a standalone nft script, so CI can
// feed the exact text to `nft --check -f -` (testdata/guestinput.nft).
func GuestInputDocument(g GuestInput) string { return GuestInputRuleset(g) }
