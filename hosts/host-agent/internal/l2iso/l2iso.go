// Package l2iso builds and verifies the cross-tenant isolation rule set for the
// sandbox bridge.
//
// Like internal/netguard it is deliberately PURE: no exec, no nftables, no
// root, no OS-specific syscalls. Everything that decides WHAT gets programmed,
// and everything that decides whether what is programmed is CORRECT, lives here
// so it can be unit-tested natively on any platform. The code that shells out to
// nft lives in cmd/host-agent/l2iso.go and is Linux-only.
//
// Why this exists: every sandbox on a host shares one flat /16 on pt-br0, so
// guest-to-guest traffic is L2-switched by the bridge and never reaches the IP
// forward hook where all the isolation rules used to live. br_netfilter is not
// loaded on any host (verified live), so nothing in the inet family sees a
// bridged frame at all. Two layers close that:
//
//   - table bridge pt_l2_v1, a forward-hook drop for pt-* to pt-* frames. The
//     bridge family fires without br_netfilter, so this is the layer that
//     actually kills the switched path.
//   - chain inet platinum_filter pt_xtenant, a forward-hook drop for the
//     pt-br0 to pt-br0 routed path, which a guest can still reach with
//     `ip route add <neighbour>/32 via 10.42.0.1`. That frame carries the
//     gateway MAC, is delivered locally, routed by the host, and re-emitted, so
//     no bridge hook ever sees it.
//
// On top of both, per-TAP anti-spoof sets bind each TAP to the IP and MAC the
// allocator handed it, which is what makes the `ip saddr` match the per-sandbox
// egress chains rely on trustworthy.
//
// Guest IPv6. Every guest's IPv6 address is DERIVED from its IPv4 one
// (GuestIP6), inside one private /64 (GuestPrefix6) that is the same on every
// host, exactly like 10.42.0.0/16. There is no second allocator, so the IPv4
// allocator's uniqueness, and every snapshot, clone and cross-host resume rule
// it already has, carry over unchanged. The prefix never leaves the host:
// table ip6 pt_nat6 masquerades it to the host's own address, because the
// provider drops any other source (measured on Scaleway, 2026-10-08).
//
// It is a ULA on purpose. RFC 6724 address selection (glibc, musl, Go,
// Chromium, c-ares) prefers IPv4 for every dual-stack destination when the
// only IPv6 source is a ULA, so traffic that works over IPv4 today stays on
// IPv4, and only IPv6-only destinations (which fail today) start working. A
// global-looking source would move every dual-stack destination to IPv6, and
// all the hosts in a region share one /64 that per-/64 rate limits (Docker
// Hub's anonymous pulls) would then count as one client.
//
// The IPv6 half of each layer above:
//   - anti-spoof binds each TAP to its derived address (tap_ip6), for both the
//     IPv6 source and the target of every neighbour advertisement, so a guest
//     can neither forge another guest's address nor claim it to the host's
//     neighbour cache (which would steal that guest's replies);
//   - pt_xtenant forwards guest IPv6 only from the guest prefix, only out the
//     uplink, only to global unicast, and only established or related traffic
//     back in (IP6Rules). Anything else is refused. Before guest IPv6 existed
//     it refused everything, and it still does when the host has no IPv6
//     uplink (IP6Egress{} — the US region, or a host whose route was lost):
//     every prod host runs net.ipv6.conf.all.forwarding=1 with an accept-all
//     forward path, so a guest that gave itself the HOST's IPv6 address could
//     otherwise get packets out (proven on dev 2026-10-08, #1490);
//   - a sandbox with an egress policy gets no IPv6 at all: its per-sandbox
//     chain refuses it (egress.go), because every policy rule, and the secrets
//     proxy redirect, is IPv4.
package l2iso

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/netip"
	"regexp"
	"sort"
	"strings"
)

// nft object names. The table name carries a schema version: if a later agent
// changes the shape of the sets or the chains, bump it rather than trying to
// mutate an incompatible table in place.
const (
	BridgeTable = "pt_l2_v1"
	SetTapIP    = "tap_ip"
	SetTapMAC   = "tap_mac"
	// SetTapIP6 binds each TAP to the IPv6 address derived from its IPv4 one.
	// Seeded alongside tap_ip from the same bindings, never separately.
	SetTapIP6 = "tap_ip6"
	// SetAntispoofExempt holds the bridge ports anti-spoof must let through
	// unchecked: ports that have no binding (a VM the agent could not
	// re-adopt). Without it one such port forced the whole chain off, so every
	// bound guest on the host could forge its source address too. Empty in the
	// steady state.
	SetAntispoofExempt = "antispoof_exempt"
	// SetPeerPairs / SetPeerIPs are the ONLY way guest-to-guest traffic is ever
	// permitted, and they are EMPTY unless the control plane explicitly seeds
	// them. An empty set is byte-for-byte today's behaviour: the two drops below
	// are unchanged and still catch everything.
	//
	// Membership is an explicit ORDERED PAIR of interfaces (and of addresses, on
	// the routed side), both directions seeded separately. There is deliberately
	// no "same tenant" predicate in the datapath — the agent cannot know an org,
	// and a wildcard here would be a cross-tenant hole. The CP decides who may
	// pair and writes elements, exactly as it does for tap_ip / tap_mac.
	//
	// Why this exists: a cell runtime (runtimes.ts) acknowledges a durable write
	// once every follower holds the segment on disk. Co-locating both followers
	// in ONE microVM makes them share a failure domain — measured on dev, killing
	// that VM lost 37.2% of ACKNOWLEDGED writes (1070 of 2874). Peering across
	// microVMs is the only arrangement that is both fast and durable. See
	// infra/celld/PEERING.md for the measurements and the rollout steps.
	SetPeerPairs = "peer_pairs"
	SetPeerIPs   = "peer_ips"
	// NOT "fwd": that is a reserved word in the nft parser (it is the verdict
	// keyword used by `fwd to <dev>`), so `add chain bridge pt_l2_v1 fwd {...}`
	// fails with "unexpected fwd, expecting string or last" and the WHOLE
	// ruleset is rejected. Verified against nftables v1.1.6: the golden-file
	// test passed while the kernel refused the document, so isolation silently
	// did not exist. See TestRulesetIsAcceptedByNft for the guard.
	FwdChain       = "xtenant"
	AntispoofChain = "antispoof"

	FilterTable  = "platinum_filter"
	XtenantChain = "pt_xtenant"

	BridgeIface = "pt-br0"
	// TapPrefix is the iifname wildcard every TAP this agent creates matches
	// (pt-tap-*, pt-clo-*, pt-fork-*). It also matches the bridge itself, which
	// is harmless: the bridge is never an ingress PORT of itself, so no frame is
	// ever forwarded with iifname pt-br0 in the bridge family.
	TapPrefix = "pt-*"
)

// Base-chain priorities.
//
// FwdPriority / AntispoofPriority are low negatives in the bridge family so
// they run ahead of anything an operator may add later.
//
// XtenantPriority is -20, NOT -10: inet platinum_filter already has a base
// forward chain at -10 (the metadata guard, internal/netguard.Priority), and
// that chain contains a TERMINAL `ct state established,related accept`. Two
// base chains at the same priority have an unspecified relative order, so
// sharing -10 would make the routed cross-tenant drop racy against a terminal
// accept. -20 is strictly before it.
const (
	FwdPriority       = -200
	AntispoofPriority = -300
	XtenantPriority   = -20
)

// Named counters. They are created by the ruleset and NEVER deleted or flushed,
// so an audit-mode measurement accumulates across the whole rollout instead of
// being reset by every re-apply.
const (
	CounterXtenant       = "c_xtenant"
	CounterXtenantRouted = "c_xtenant_routed"
	// CounterPeer / CounterPeerRouted make an allowed pair auditable: c_peer
	// rising while c_xtenant stays flat is exactly what a healthy peering looks
	// like, and a nonzero c_peer on a host that should have no pairs is a bug.
	CounterPeer       = "c_peer"
	CounterPeerRouted = "c_peer_routed"
	// CounterIP6Forward counts IPv6 the host refused to forward for a guest:
	// a forged source, a destination other than the internet, a sandbox whose
	// host has no IPv6 uplink, or unsolicited traffic towards a guest.
	CounterIP6Forward = "c_ip6_fwd"
	CounterSpoofIP    = "c_spoof_ip"
	CounterSpoofARP   = "c_spoof_arp"
	CounterSpoofMAC   = "c_spoof_mac"
	CounterSpoofIP6   = "c_spoof_ip6"
	// CounterSpoofND counts neighbour advertisements claiming an address the
	// TAP does not own: the IPv6 form of a forged ARP reply.
	CounterSpoofND = "c_spoof_nd"
	// CounterSpoofEtherType counts frames from a TAP that are not IPv4, ARP
	// or IPv6: VLAN-tagged ones above all (see AntispoofRules).
	CounterSpoofEtherType = "c_spoof_etype"
)

// etherTypeCommentPrefix marks the anti-spoof chain's EtherType allowlist.
// The rest of the comment is a hash of the rule text (EtherTypeTag), which
// is how VerifyAntispoof tells this rule from an older chain without it.
const etherTypeCommentPrefix = "pt-etype "

// Guest IPv6 addressing (see the package comment).
const (
	// GuestPrefix6 is the /64 every guest's IPv6 address is derived into.
	// fd11:17ec:184c is a random RFC 4193 global ID (openssl rand, 2026-10-08),
	// so it cannot collide with a ULA a customer's own network uses by accident.
	GuestPrefix6 = "fd11:17ec:184c::/64"
	// GatewayIP6 is the host's address on the bridge, the guests' next hop.
	// Its interface ID (::1) is never derived for a guest: GuestIP6 puts an
	// IPv4 address starting 10.42 in the low 32 bits.
	GatewayIP6 = "fd11:17ec:184c::1"
	// GuestPrefixLen6 is the on-link prefix length guests are configured with.
	GuestPrefixLen6 = 64

	// Nat6Table masquerades the guest prefix to the host's own address. A table
	// of its own, not a chain in platinum_nat: 03-network.sh deletes and
	// recreates that table wholesale.
	Nat6Table = "pt_nat6"
	Nat6Chain = "postrouting"
	// Nat6Priority is srcnat, the standard masquerade hook point.
	Nat6Priority = 100

	// ip6CommentPrefix marks every rule this package programs for guest IPv6.
	// The rest of the comment is a hash of the rule text (IP6Tag), which is
	// how verification tells "these rules" from "an older or different set".
	ip6CommentPrefix = "pt-ip6 "
)

var guestPrefix6 = netip.MustParsePrefix(GuestPrefix6)

// GuestIP6 derives a guest's IPv6 address from its IPv4 one: the guest prefix
// with the IPv4 address in the low 32 bits, so 10.42.1.5 becomes
// fd11:17ec:184c::a2a:105. The IPv4 allocator already makes the address
// unique on its host, so this one is too. ok is false for anything outside
// 10.42.0.0/16, which no guest is ever given.
//
// The string is in RFC 5952 canonical form, which is also how nft prints set
// elements, so the two compare equal as strings.
func GuestIP6(v4 string) (string, bool) {
	a, err := netip.ParseAddr(strings.TrimSpace(v4))
	if err != nil || !a.Is4() {
		return "", false
	}
	b := a.As4()
	if b[0] != 10 || b[1] != 42 {
		return "", false
	}
	out := guestPrefix6.Addr().As16()
	copy(out[12:], b[:])
	return netip.AddrFrom16(out).String(), true
}

// canonicalIP6 returns an IPv6 address in RFC 5952 form, or the input when it
// does not parse (so a malformed element still differs from every want).
func canonicalIP6(s string) string {
	a, err := netip.ParseAddr(strings.TrimSpace(s))
	if err != nil || !a.Is6() {
		return s
	}
	return a.String()
}

// IP6Egress is what the host does with guest IPv6.
//
// The zero value is OFF: nothing is forwarded for a guest, and a packet from
// the guest prefix is refused with an ICMPv6 error so the guest's connect
// fails at once instead of timing out (a guest carries its IPv6 address
// across a resume onto a host that has no IPv6 uplink).
//
// Uplink set is ON: guest IPv6 is forwarded out that interface and
// masqueraded to its address.
type IP6Egress struct {
	Uplink string
}

// On reports whether guest IPv6 is forwarded.
func (e IP6Egress) On() bool { return e.Uplink != "" }

// ifaceNameRe is what an uplink name has to look like before it is written
// into an nft script.
var ifaceNameRe = regexp.MustCompile(`^[A-Za-z0-9_.@:-]{1,15}$`)

// ValidUplink reports whether name is safe to place in a rule.
func ValidUplink(name string) bool { return ifaceNameRe.MatchString(name) }

// IP6Rules returns the guest-IPv6 rules of pt_xtenant, i.e. everything after
// `add rule inet platinum_filter pt_xtenant`, WITHOUT their comment. Order is
// the mechanism, as everywhere in this chain:
//
//	ON:  1. a source outside the guest prefix is dropped (silently: a reply
//	        would go to a forged address). This is the #1490 hole.
//	     2. anything not leaving by the uplink is refused, which includes
//	        guest-to-guest through the host and any other host interface.
//	     3. anything not going to global unicast is refused, and so is 6to4,
//	        which embeds an arbitrary IPv4 address (2002:a9fe:: is metadata).
//	     4. towards the bridge, only replies to the guest prefix get through:
//	        nothing on the internet can open a connection to a guest.
//	OFF: the guest prefix is refused, then everything else is dropped, in
//	     both directions.
//
// A refusal is `reject` (ICMPv6 administratively prohibited), so the guest's
// connect fails immediately and an application falls back to IPv4.
func IP6Rules(e IP6Egress) []string {
	const reject = "reject with icmpv6 type admin-prohibited"
	in := fmt.Sprintf("meta nfproto ipv6 iifname %q", BridgeIface)
	out := fmt.Sprintf("meta nfproto ipv6 oifname %q", BridgeIface)
	cnt := "counter name " + CounterIP6Forward
	if !e.On() {
		return []string{
			fmt.Sprintf("%s ip6 saddr %s %s %s", in, GuestPrefix6, cnt, reject),
			fmt.Sprintf("%s %s drop", in, cnt),
			fmt.Sprintf("%s %s drop", out, cnt),
		}
	}
	return []string{
		fmt.Sprintf("%s ip6 saddr != %s %s drop", in, GuestPrefix6, cnt),
		fmt.Sprintf("%s oifname != %q %s %s", in, e.Uplink, cnt, reject),
		fmt.Sprintf("%s ip6 daddr != 2000::/3 %s %s", in, cnt, reject),
		fmt.Sprintf("%s ip6 daddr 2002::/16 %s %s", in, cnt, reject),
		fmt.Sprintf("%s ip6 daddr != %s %s drop", out, GuestPrefix6, cnt),
		fmt.Sprintf("%s ct state != { established, related } %s drop", out, cnt),
	}
}

// IP6Tag is the comment carried by every rule of one generation of the guest
// IPv6 rules: a hash of their exact text. Anything that changes the rules — a
// new agent, the uplink appearing or changing, the kill switch — changes the
// tag, so verification fails and the whole set is re-applied in one
// transaction.
func IP6Tag(rules []string) string {
	sum := sha256.Sum256([]byte(strings.Join(rules, "\n")))
	return ip6CommentPrefix + hex.EncodeToString(sum[:4])
}

// Nat6Rule is the masquerade rule of table ip6 pt_nat6, without its comment.
func Nat6Rule(uplink string) string {
	return fmt.Sprintf("oifname %q ip6 saddr %s counter masquerade", uplink, GuestPrefix6)
}

// Nat6Ruleset installs the guest-IPv6 masquerade. Only meaningful ON; the
// caller removes the table when guest IPv6 is off.
func Nat6Ruleset(uplink string) string {
	var b strings.Builder
	p := func(f string, a ...any) { fmt.Fprintf(&b, f+"\n", a...) }
	rule := Nat6Rule(uplink)
	p("add table ip6 %s", Nat6Table)
	p("add chain ip6 %s %s { type nat hook postrouting priority %d ; policy accept ; }", Nat6Table, Nat6Chain, Nat6Priority)
	p("flush chain ip6 %s %s", Nat6Table, Nat6Chain)
	p("add rule ip6 %s %s %s comment %q", Nat6Table, Nat6Chain, rule, IP6Tag([]string{rule}))
	return b.String()
}

// VerifyNat6 reports whether table ip6 pt_nat6 holds exactly the masquerade
// for this uplink.
func VerifyNat6(d *Doc, uplink string) error {
	hook, prio, exists, isBase := d.chainSpec(Nat6Chain)
	if !exists || !isBase || hook != "postrouting" || prio != Nat6Priority {
		return fmt.Errorf("chain ip6 %s %s is not a postrouting base chain at priority %d", Nat6Table, Nat6Chain, Nat6Priority)
	}
	if err := d.verifyTagged(Nat6Chain, []string{Nat6Rule(uplink)}); err != nil {
		return fmt.Errorf("chain ip6 %s %s: %w", Nat6Table, Nat6Chain, err)
	}
	return nil
}

// Mode selects how the ANTI-SPOOF rules behave. The two cross-tenant drops are
// unconditional in both modes: audit exists to measure how much legitimate
// traffic anti-spoof would break, not to leave tenants reachable from each
// other.
type Mode string

const (
	ModeEnforce Mode = "enforce"
	ModeAudit   Mode = "audit"
)

// ParseMode maps PT_L2_ISOLATION onto a Mode.
//
// UNSET maps to ModeAudit, not ModeEnforce. No installer or systemd unit seeds
// this variable, so an enforce default meant every upgraded host armed anti-spoof
// the moment the binary rolled, silently defeating the staged rollout this was
// supposed to have. Audit is the safe landing spot for a host nobody has made a
// decision about yet; enabling anti-spoof enforcement is now an explicit act.
//
// Note this only gates ANTI-SPOOF. The two cross-tenant drops are unconditional
// in both modes by design, so audit is not an "isolation off" switch and there is
// deliberately no such switch. An unrecognised value still means enforce with
// ok=false so the caller warns: a typo should not silently weaken a host an
// operator explicitly configured.
func ParseMode(s string) (Mode, bool) {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "", string(ModeAudit):
		return ModeAudit, true
	case string(ModeEnforce):
		return ModeEnforce, true
	default:
		return ModeEnforce, false
	}
}

// L2Ruleset is the bridge-family layer, as one `nft -f -` script.
//
// Every object statement is `add`, which is idempotent in nft and does NOT
// clear an existing set's elements or a named counter's value. That property is
// what makes re-applying this on a host full of running guests safe: the agent
// can assert the drop without ever blackholing a VM whose element it has not
// re-seeded yet.
//
// The only flush is `flush chain ... fwd`, and it shares a transaction with the
// re-add of the drop, so there is no window in which the drop is absent.
//
// The antispoof chain is created EMPTY here on purpose. Its rules come only
// from AntispoofScript, which the capability check never calls: arming
// anti-spoof before VM recovery has populated the sets would blackhole every
// guest already running on the host.
func L2Ruleset() string {
	var b strings.Builder
	p := func(f string, a ...any) { fmt.Fprintf(&b, f+"\n", a...) }
	p("add table bridge %s", BridgeTable)
	p("add set bridge %s %s { type ifname . ipv4_addr ; }", BridgeTable, SetTapIP)
	p("add set bridge %s %s { type ifname . ether_addr ; }", BridgeTable, SetTapMAC)
	p("add set bridge %s %s { type ifname . ipv6_addr ; }", BridgeTable, SetTapIP6)
	p("add set bridge %s %s { type ifname . ifname ; }", BridgeTable, SetPeerPairs)
	for _, c := range []string{CounterXtenant, CounterPeer, CounterSpoofIP, CounterSpoofARP, CounterSpoofMAC, CounterSpoofIP6, CounterSpoofND} {
		p("add counter bridge %s %s", BridgeTable, c)
	}
	p("add chain bridge %s %s { type filter hook prerouting priority %d ; policy accept ; }",
		BridgeTable, AntispoofChain, AntispoofPriority)
	p("add chain bridge %s %s { type filter hook forward priority %d ; policy accept ; }",
		BridgeTable, FwdChain, FwdPriority)
	p("flush chain bridge %s %s", BridgeTable, FwdChain)
	// ORDER IS THE MECHANISM. nft evaluates in order and the chain policy is
	// accept, so this allow must precede the drop; with the set empty it matches
	// nothing and the drop below is reached for every frame, as today.
	p("add rule bridge %s %s iifname . oifname @%s counter name %s accept",
		BridgeTable, FwdChain, SetPeerPairs, CounterPeer)
	p("add rule bridge %s %s iifname %q oifname %q counter name %s drop",
		BridgeTable, FwdChain, TapPrefix, TapPrefix, CounterXtenant)
	return b.String()
}

// L3Ruleset is the routed layer, as one `nft -f -` script. `add table` is
// idempotent and leaves platinum_filter's existing contents (the forward chain,
// the metadata guard, every per-sandbox egress chain) untouched.
func L3Ruleset(e IP6Egress) string {
	var b strings.Builder
	p := func(f string, a ...any) { fmt.Fprintf(&b, f+"\n", a...) }
	p("add table inet %s", FilterTable)
	p("add set inet %s %s { type ipv4_addr . ipv4_addr ; }", FilterTable, SetPeerIPs)
	p("add counter inet %s %s", FilterTable, CounterXtenantRouted)
	p("add counter inet %s %s", FilterTable, CounterPeerRouted)
	p("add counter inet %s %s", FilterTable, CounterIP6Forward)
	p("add chain inet %s %s { type filter hook forward priority %d ; policy accept ; }",
		FilterTable, XtenantChain, XtenantPriority)
	p("flush chain inet %s %s", FilterTable, XtenantChain)
	// Same ordering rule as the bridge layer, and the same empty-set default.
	p("add rule inet %s %s ip saddr . ip daddr @%s counter name %s accept",
		FilterTable, XtenantChain, SetPeerIPs, CounterPeerRouted)
	// Guest IPv6 (see IP6Rules). AFTER the peer accept, which matches IPv4
	// only, because hasSetAcceptBeforeDrop reads the first drop as the end of
	// the allowlist.
	rules := IP6Rules(e)
	tag := IP6Tag(rules)
	for _, r := range rules {
		p("add rule inet %s %s %s comment %q", FilterTable, XtenantChain, r, tag)
	}
	p("add rule inet %s %s iifname %q oifname %q counter name %s drop",
		FilterTable, XtenantChain, BridgeIface, BridgeIface, CounterXtenantRouted)
	return b.String()
}

// antispoofVerdict is the anti-spoof rules' verdict: none in audit mode, so
// the rules only count.
func antispoofVerdict(mode Mode) string {
	if mode == ModeAudit {
		return ""
	}
	return " drop"
}

// etherTypeRule is the anti-spoof chain's first rule, without its comment.
func etherTypeRule(mode Mode) string {
	return fmt.Sprintf("iifname %q ether type != { ip, arp, ip6 } counter name %s%s",
		TapPrefix, CounterSpoofEtherType, antispoofVerdict(mode))
}

// EtherTypeTag is the comment the EtherType allowlist carries in mode: a hash
// of its exact text, so a chain programmed for the other mode, or by an agent
// that predates the rule, does not verify.
func EtherTypeTag(mode Mode) string {
	sum := sha256.Sum256([]byte(etherTypeRule(mode)))
	return etherTypeCommentPrefix + hex.EncodeToString(sum[:4])
}

// AntispoofRules returns the bodies of the anti-spoof rules, i.e. everything
// after `add rule bridge pt_l2_v1 antispoof`. In audit mode the verdict is
// omitted so the rule only counts.
//
// THE ETHERTYPE ALLOWLIST IS FIRST, and it is what the others rest on. Each
// address rule begins by matching its EtherType (`ether type ip`, `ether type
// arp`, ...), and nft reads `ether type` as the frame carries it, so an
// 802.1Q frame (0x8100, even VLAN 0, a bare priority tag) or an 802.1ad /
// 0x9100 QinQ one matched none of them: only the MAC rule applied. The host
// then strips a VLAN-0 tag and hands the inner packet to its own stack.
// Proven on a Dev and a prod host (2026-11-16): an ICMP echo to 10.42.0.1
// from a forged 10.42.255.254, sent over AF_PACKET, drew no ARP who-has for
// the forged source untagged (dropped here) and one per packet with a VLAN-0
// tag (it reached the host's IP stack). The ARP and IPv6 rules start with
// the same match, so a tagged ARP reply claiming a neighbour's address was
// not read by them either. Guests on the flat 10.42/16 network send IPv4,
// ARP and IPv6 only; anything else from a TAP is dropped before any other
// rule reads it, and counted as what it is.
func AntispoofRules(mode Mode) []string {
	verdict := antispoofVerdict(mode)
	return []string{
		fmt.Sprintf("%s comment %q", etherTypeRule(mode), EtherTypeTag(mode)),
		// Ports with no binding pass the address rules below unchecked. Second,
		// so the EtherType allowlist still applies to them. Only the ports in
		// the set lose anti-spoof; every bound TAP keeps it.
		fmt.Sprintf("iifname @%s accept", SetAntispoofExempt),
		fmt.Sprintf("iifname %q ether type ip meta iifname . ip saddr != @%s counter name %s%s",
			TapPrefix, SetTapIP, CounterSpoofIP, verdict),
		fmt.Sprintf("iifname %q ether type arp meta iifname . arp saddr ip != @%s counter name %s%s",
			TapPrefix, SetTapIP, CounterSpoofARP, verdict),
		fmt.Sprintf("iifname %q meta iifname . ether saddr != @%s counter name %s%s",
			TapPrefix, SetTapMAC, CounterSpoofMAC, verdict),
		// IPv6 source. Link-local and the unspecified address stay open:
		// neighbour discovery and duplicate address detection use them, they
		// are never forwarded, and a guest has to keep reaching the host.
		fmt.Sprintf("iifname %q ether type ip6 ip6 saddr != { ::, fe80::/10 } meta iifname . ip6 saddr != @%s counter name %s%s",
			TapPrefix, SetTapIP6, CounterSpoofIP6, verdict),
		// The IPv6 ARP reply. Without it a guest can advertise another guest's
		// RFC 6980 / 7113: valid Neighbor Discovery never uses IPv6 extension
		// headers. On the bridge hook `icmpv6` matches only the immediate
		// ip6 nexthdr, so drop guest packets carrying extension headers (0 Hop-by-Hop,
		// 43 Routing, 44 Fragment, 60 Destination Options) toward link-local,
		// multicast, or the gateway before ND inspection.
		fmt.Sprintf("iifname %q ether type ip6 ip6 nexthdr { 0, 43, 44, 60 } ip6 daddr { ff02::/16, fe80::/10, %s } counter name %s%s",
			TapPrefix, GatewayIP6, CounterSpoofND, verdict),
		// address with its own MAC and the host sends that guest's replies to it.
		fmt.Sprintf("iifname %q icmpv6 type nd-neighbor-advert icmpv6 taddr != fe80::/10 meta iifname . icmpv6 taddr != @%s counter name %s%s",
			TapPrefix, SetTapIP6, CounterSpoofND, verdict),
	}
}

// AntispoofScript flushes the anti-spoof chain and re-adds the rules in ONE
// transaction, so the chain is never partially populated.
//
// It declares the EtherType rule's counter itself, not L2Ruleset: on a
// running host the bridge table verifies, so L2Ruleset is not re-applied, and
// a rule naming a counter that does not exist fails the whole transaction.
// `add counter` keeps an existing counter's count, as L2Ruleset relies on.
func AntispoofScript(mode Mode, exempt ...string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "flush chain bridge %s %s\n", BridgeTable, AntispoofChain)
	fmt.Fprintf(&b, "add counter bridge %s %s\n", BridgeTable, CounterSpoofEtherType)
	b.WriteString(ExemptScript(exempt))
	for _, r := range AntispoofRules(mode) {
		fmt.Fprintf(&b, "add rule bridge %s %s %s\n", BridgeTable, AntispoofChain, r)
	}
	return b.String()
}

// ExemptScript makes the exempt set hold exactly ports. The set is declared
// here (idempotent) rather than in L2Ruleset, so a host whose bridge table
// predates it gains it on its next arm, the same way it gains a new rule.
func ExemptScript(ports []string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "add set bridge %s %s { type ifname ; }\n", BridgeTable, SetAntispoofExempt)
	fmt.Fprintf(&b, "flush set bridge %s %s\n", BridgeTable, SetAntispoofExempt)
	if len(ports) > 0 {
		q := make([]string, len(ports))
		for i, p := range ports {
			q[i] = fmt.Sprintf("%q", p)
		}
		fmt.Fprintf(&b, "add element bridge %s %s { %s }\n", BridgeTable, SetAntispoofExempt, strings.Join(q, ", "))
	}
	return b.String()
}

// DisarmAntispoofScript empties the anti-spoof chain, leaving it policy accept.
// Used when set coverage is incomplete: anti-spoof self-disables rather than
// blackholing a guest the agent cannot account for.
func DisarmAntispoofScript() string {
	return fmt.Sprintf("flush chain bridge %s %s\n", BridgeTable, AntispoofChain)
}

// Document renders everything this package programs as one standalone nft
// script: the bridge table, the armed anti-spoof rules and the routed chain. It
// exists so CI can feed the exact text to `nft --check -f -` on a Linux runner.
// That is the only automated proof that nft accepts these rules at all:
// concatenated `ifname . ipv4_addr` sets, `arp saddr ip` in the bridge family
// and named counter references cannot be exercised on a dev machine, and a
// syntax error in the phase-A ruleset is fatal on a fail-closed gate.
//
// With guest IPv6 on it also carries the masquerade table.
func Document(mode Mode, e IP6Egress) string {
	doc := L2Ruleset() + AntispoofScript(mode) + L3Ruleset(e)
	if e.On() {
		doc += Nat6Ruleset(e.Uplink)
	}
	return doc
}

// ---------------------------------------------------------------------------
// Element commands
// ---------------------------------------------------------------------------

// Binding is one TAP's allocated address pair.
type Binding struct {
	Tap string
	IP  string
	MAC string
}

// Elem is one set element: an interface name concatenated with a value (an IPv4
// address in tap_ip, an ether address in tap_mac).
type Elem struct {
	Tap string
	Val string
}

// ValidateTapName reports whether tap is a safe Linux ifname for nft/ip rules.
func ValidateTapName(tap string) error {
	if len(tap) == 0 || len(tap) > 15 {
		return fmt.Errorf("l2iso: invalid tap name length %q", tap)
	}
	for i := 0; i < len(tap); i++ {
		c := tap[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.') {
			return fmt.Errorf("l2iso: invalid tap name character in %q", tap)
		}
	}
	return nil
}

// ValidateElem verifies that an nft bridge set element cannot inject syntax
// into `nft -f -` scripts.
func ValidateElem(set string, e Elem) error {
	if err := ValidateTapName(e.Tap); err != nil {
		return err
	}
	switch set {
	case SetTapIP:
		a, err := netip.ParseAddr(e.Val)
		if err != nil || !a.Is4() {
			return fmt.Errorf("l2iso: invalid ipv4 %q", e.Val)
		}
	case SetTapIP6:
		a, err := netip.ParseAddr(e.Val)
		if err != nil || !a.Is6() {
			return fmt.Errorf("l2iso: invalid ipv6 %q", e.Val)
		}
	case SetTapMAC:
		if len(e.Val) != 17 {
			return fmt.Errorf("l2iso: invalid mac %q", e.Val)
		}
		for i := 0; i < 17; i++ {
			c := e.Val[i]
			if i%3 == 2 {
				if c != ':' {
					return fmt.Errorf("l2iso: invalid mac %q", e.Val)
				}
			} else if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
				return fmt.Errorf("l2iso: invalid mac %q", e.Val)
			}
		}
	default:
		return fmt.Errorf("l2iso: unsupported set %q", set)
	}
	return nil
}

// AddElementArgs returns the `nft` argv (without the leading "nft") that adds
// one element. `add element` is idempotent in nft.
func AddElementArgs(set string, e Elem) []string {
	return []string{"add", "element", "bridge", BridgeTable, set,
		fmt.Sprintf("{ %q . %s }", e.Tap, e.Val)}
}

// DelElementArgs returns the `nft` argv that removes one element.
func DelElementArgs(set string, e Elem) []string {
	return []string{"delete", "element", "bridge", BridgeTable, set,
		fmt.Sprintf("{ %q . %s }", e.Tap, e.Val)}
}

// MACToIP decodes the 02:42:00:00:HI:LO MAC the allocator derives from an IP
// back into that IP, plus the numeric pool position. Used on the restore path,
// where the snapshot's config carries the MAC but not the IP.
func MACToIP(mac string) (ip string, ipNum int, ok bool) {
	parts := strings.Split(strings.TrimSpace(mac), ":")
	if len(parts) != 6 {
		return "", 0, false
	}
	var hi, lo int
	if _, err := fmt.Sscanf(parts[4], "%x", &hi); err != nil {
		return "", 0, false
	}
	if _, err := fmt.Sscanf(parts[5], "%x", &lo); err != nil {
		return "", 0, false
	}
	if hi < 0 || hi > 255 || lo < 0 || lo > 255 {
		return "", 0, false
	}
	// The allocator never hands out a .0 or .255 host octet, so a MAC decoding
	// to one did not come from allocIP and must not be trusted as an IP.
	if lo == 0 || lo == 255 {
		return "", 0, false
	}
	return fmt.Sprintf("10.42.%d.%d", hi, lo), (hi << 8) | lo, true
}

// ---------------------------------------------------------------------------
// nft -j parsing and verification
// ---------------------------------------------------------------------------

// Doc is the subset of `nft -j list table ...` output this package reads.
// Parsing JSON rather than grepping rendered text is deliberate: rule text
// varies by nft version and every counter value changes with every packet, so a
// substring match would report false drift and, on a fail-closed gate, would
// quarantine the fleet.
type Doc struct {
	Nftables []struct {
		Set   *docSet `json:"set"`
		Chain *struct {
			Name string `json:"name"`
			Type string `json:"type"`
			Hook string `json:"hook"`
			Prio *int   `json:"prio"`
		} `json:"chain"`
		Rule *struct {
			Chain   string            `json:"chain"`
			Expr    []json.RawMessage `json:"expr"`
			Comment string            `json:"comment"`
		} `json:"rule"`
	} `json:"nftables"`
}

// docSet is one set of the document. Size, Timeout (seconds) and Flags stay raw
// so that a shape this package does not expect fails only the one check that
// reads them (verifyBuildPeerSet), never Parse, which every guard depends on.
type docSet struct {
	Name    string          `json:"name"`
	Type    json.RawMessage `json:"type"`
	Elem    []json.RawMessage
	Size    json.RawMessage `json:"size"`
	Timeout json.RawMessage `json:"timeout"`
	Flags   json.RawMessage `json:"flags"`
}

// set returns the named set, or nil.
func (d *Doc) set(name string) *docSet {
	for _, it := range d.Nftables {
		if it.Set != nil && it.Set.Name == name {
			return it.Set
		}
	}
	return nil
}

// Parse decodes `nft -j list table ...` output.
func Parse(b []byte) (*Doc, error) {
	var d Doc
	if err := json.Unmarshal(b, &d); err != nil {
		return nil, fmt.Errorf("parse nft json: %w", err)
	}
	return &d, nil
}

// setKeyType returns the set's key type as a slice ("ifname", "ipv4_addr").
func (d *Doc) setKeyType(name string) ([]string, bool) {
	for _, it := range d.Nftables {
		if it.Set == nil || it.Set.Name != name {
			continue
		}
		var multi []string
		if json.Unmarshal(it.Set.Type, &multi) == nil {
			return multi, true
		}
		var single string
		if json.Unmarshal(it.Set.Type, &single) == nil {
			return []string{single}, true
		}
		return nil, true
	}
	return nil, false
}

// Elements returns the elements of a named set. Handles both the bare
// {"concat": [...]} shape and the {"elem": {"val": {"concat": [...]}}} shape
// nft uses when an element carries attributes.
func (d *Doc) Elements(set string) []Elem {
	var out []Elem
	for _, it := range d.Nftables {
		if it.Set == nil || it.Set.Name != set {
			continue
		}
		for _, raw := range it.Set.Elem {
			if e, ok := parseElem(raw); ok {
				out = append(out, e)
			}
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Tap != out[j].Tap {
			return out[i].Tap < out[j].Tap
		}
		return out[i].Val < out[j].Val
	})
	return out
}

// PeerElements reads an ordered-pair set as PeerElems. Both peer sets are
// two-field concatenations (ifname . ifname, ipv4_addr . ipv4_addr), so the
// generic element parser already handles them; this only renames the halves,
// because in a peer set neither side is a "value" belonging to the other —
// they are two symmetric endpoints, and calling one of them Tap would invite
// exactly the wrong reading at the call site.
func (d *Doc) PeerElements(set string) []PeerElem {
	raw := d.Elements(set)
	out := make([]PeerElem, 0, len(raw))
	for _, e := range raw {
		out = append(out, PeerElem{A: e.Tap, B: e.Val})
	}
	return out
}

func parseElem(raw json.RawMessage) (Elem, bool) {
	var concat struct {
		Concat []string `json:"concat"`
	}
	if json.Unmarshal(raw, &concat) == nil && len(concat.Concat) == 2 {
		return Elem{Tap: concat.Concat[0], Val: concat.Concat[1]}, true
	}
	var wrapped struct {
		Elem struct {
			Val struct {
				Concat []string `json:"concat"`
			} `json:"val"`
		} `json:"elem"`
	}
	if json.Unmarshal(raw, &wrapped) == nil && len(wrapped.Elem.Val.Concat) == 2 {
		return Elem{Tap: wrapped.Elem.Val.Concat[0], Val: wrapped.Elem.Val.Concat[1]}, true
	}
	return Elem{}, false
}

// HasChain reports whether a chain of this name exists in the document, base
// chain or not. Used by the build-egress glue to tear down a stale chain on a
// host that no longer has the build slice.
func (d *Doc) HasChain(name string) bool {
	for _, it := range d.Nftables {
		if it.Chain != nil && it.Chain.Name == name {
			return true
		}
	}
	return false
}

// HasSet reports whether a set of this name exists in the document. The
// build-egress glue uses it to tear down the peer set with its chains.
func (d *Doc) HasSet(name string) bool {
	_, ok := d.setKeyType(name)
	return ok
}

// chainSpec reports a base chain's hook and priority.
func (d *Doc) chainSpec(name string) (hook string, prio int, exists, isBase bool) {
	for _, it := range d.Nftables {
		if it.Chain == nil || it.Chain.Name != name {
			continue
		}
		if it.Chain.Prio == nil {
			return "", 0, true, false
		}
		return it.Chain.Hook, *it.Chain.Prio, true, true
	}
	return "", 0, false, false
}

// hasDropRule reports whether a chain contains at least one rule whose
// expression list ends in a drop verdict.
func (d *Doc) hasDropRule(chain string) bool {
	for _, it := range d.Nftables {
		if it.Rule != nil && it.Rule.Chain == chain && exprDrops(it.Rule.Expr) {
			return true
		}
	}
	return false
}

// exprDrops reports whether a rule's expression list holds a drop verdict.
func exprDrops(expr []json.RawMessage) bool {
	for _, e := range expr {
		var m map[string]json.RawMessage
		if json.Unmarshal(e, &m) != nil {
			continue
		}
		if _, ok := m["drop"]; ok {
			return true
		}
	}
	return false
}

// firstRule returns the expressions and comment of CHAIN's first rule.
func (d *Doc) firstRule(chain string) (expr []json.RawMessage, comment string, ok bool) {
	for _, it := range d.Nftables {
		if it.Rule != nil && it.Rule.Chain == chain {
			return it.Rule.Expr, it.Rule.Comment, true
		}
	}
	return nil, "", false
}

// VerifyAntispoof reports whether the anti-spoof chain holds what
// AntispoofScript(mode) programs: as many rules as AntispoofRules, the
// EtherType allowlist FIRST and only once, and, enforcing, dropping. A rule
// count alone passed a chain an older agent armed, which lacks the
// allowlist. First, so a tagged frame is counted as one and no rule ever
// placed ahead of it can let one through. ensureAntispoof re-applies the
// chain while this fails, and reports anti-spoof armed only once the
// read-back passes it.
func VerifyAntispoof(d *Doc, mode Mode) error {
	chain := fmt.Sprintf("chain bridge %s %s", BridgeTable, AntispoofChain)
	if n, want := d.RuleCount(AntispoofChain), len(AntispoofRules(mode)); n != want {
		return fmt.Errorf("%s holds %d rules, want %d", chain, n, want)
	}
	tag := EtherTypeTag(mode)
	if err := d.verifyTaggedPrefix(AntispoofChain, etherTypeCommentPrefix, []string{etherTypeRule(mode)},
		func([]string) string { return tag }); err != nil {
		return fmt.Errorf("%s: EtherType allowlist: %w", chain, err)
	}
	expr, comment, _ := d.firstRule(AntispoofChain)
	if comment != tag {
		return fmt.Errorf("%s: the EtherType allowlist is not the first rule", chain)
	}
	if mode == ModeEnforce && !exprDrops(expr) {
		return fmt.Errorf("%s: the EtherType allowlist does not drop", chain)
	}
	return nil
}

// hasSetAcceptBeforeDrop reports whether CHAIN holds a rule that matches
// against @SET and accepts, with no drop ahead of it. Rule ORDER is the whole
// guarantee: a peer accept that sits after the cross-tenant drop is dead code,
// which is exactly what a bare `add rule` onto an old chain would produce.
// The install scripts flush the chain before re-adding both rules for that
// reason, and this check is what makes them run on a host whose ruleset
// predates peering — dev on 2026-09-04 passed every other check with
// `add element … peer_pairs` failing "No such file or directory" for hours.
func (d *Doc) hasSetAcceptBeforeDrop(chain, set string) bool {
	ref := []byte(`"@` + set + `"`)
	for _, it := range d.Nftables {
		if it.Rule == nil || it.Rule.Chain != chain {
			continue
		}
		refersToSet, accepts, drops := false, false, false
		for _, e := range it.Rule.Expr {
			if bytes.Contains(e, ref) {
				refersToSet = true
			}
			var m map[string]json.RawMessage
			if json.Unmarshal(e, &m) != nil {
				continue
			}
			if _, ok := m["accept"]; ok {
				accepts = true
			}
			if _, ok := m["drop"]; ok {
				drops = true
			}
		}
		if refersToSet && accepts {
			return true
		}
		if drops {
			return false
		}
	}
	return false
}

// RuleCount returns how many rules a chain holds.
func (d *Doc) RuleCount(chain string) int {
	n := 0
	for _, it := range d.Nftables {
		if it.Rule != nil && it.Rule.Chain == chain {
			n++
		}
	}
	return n
}

// VerifyL2 reports whether the bridge layer is present and correct: both sets
// with the right key types, both chains as base chains on the right hooks, and
// the cross-tenant drop actually installed. Never trust the apply exit code;
// this is what decides whether the host is schedulable.
func VerifyL2(d *Doc) error {
	for _, s := range []struct {
		name string
		want []string
	}{
		{SetTapIP, []string{"ifname", "ipv4_addr"}},
		{SetTapMAC, []string{"ifname", "ether_addr"}},
		{SetTapIP6, []string{"ifname", "ipv6_addr"}},
		{SetPeerPairs, []string{"ifname", "ifname"}},
	} {
		got, ok := d.setKeyType(s.name)
		if !ok {
			return fmt.Errorf("set bridge %s %s missing", BridgeTable, s.name)
		}
		if !equalStrings(got, s.want) {
			return fmt.Errorf("set bridge %s %s has key type %v, want %v", BridgeTable, s.name, got, s.want)
		}
	}
	for _, c := range []struct {
		name string
		hook string
		prio int
	}{
		{FwdChain, "forward", FwdPriority},
		{AntispoofChain, "prerouting", AntispoofPriority},
	} {
		hook, prio, exists, isBase := d.chainSpec(c.name)
		if !exists {
			return fmt.Errorf("chain bridge %s %s missing", BridgeTable, c.name)
		}
		if !isBase || hook != c.hook || prio != c.prio {
			return fmt.Errorf("chain bridge %s %s is not a base chain on %s priority %d", BridgeTable, c.name, c.hook, c.prio)
		}
	}
	if !d.hasDropRule(FwdChain) {
		return fmt.Errorf("chain bridge %s %s has no cross-tenant drop", BridgeTable, FwdChain)
	}
	if !d.hasSetAcceptBeforeDrop(FwdChain, SetPeerPairs) {
		return fmt.Errorf("chain bridge %s %s has no @%s accept ahead of the drop (ruleset predates peering)", BridgeTable, FwdChain, SetPeerPairs)
	}
	return nil
}

// VerifyL3 reports whether the routed layer is present and correct for the
// guest IPv6 state e.
func VerifyL3(d *Doc, e IP6Egress) error {
	hook, prio, exists, isBase := d.chainSpec(XtenantChain)
	if !exists {
		return fmt.Errorf("chain inet %s %s missing", FilterTable, XtenantChain)
	}
	if !isBase || hook != "forward" || prio != XtenantPriority {
		return fmt.Errorf("chain inet %s %s is not a base chain on forward priority %d", FilterTable, XtenantChain, XtenantPriority)
	}
	if !d.hasDropRule(XtenantChain) {
		return fmt.Errorf("chain inet %s %s has no routed cross-tenant drop", FilterTable, XtenantChain)
	}
	if got, ok := d.setKeyType(SetPeerIPs); !ok {
		return fmt.Errorf("set inet %s %s missing", FilterTable, SetPeerIPs)
	} else if want := []string{"ipv4_addr", "ipv4_addr"}; !equalStrings(got, want) {
		return fmt.Errorf("set inet %s %s has key type %v, want %v", FilterTable, SetPeerIPs, got, want)
	}
	if !d.hasSetAcceptBeforeDrop(XtenantChain, SetPeerIPs) {
		return fmt.Errorf("chain inet %s %s has no @%s accept ahead of the drop (ruleset predates peering)", FilterTable, XtenantChain, SetPeerIPs)
	}
	if !e.On() {
		// Read the meaning, not just the tag: with guest IPv6 off nothing may be
		// forwarded for a guest at all.
		for _, dir := range []string{"iifname", "oifname"} {
			if !d.hasIP6BridgeDrop(XtenantChain, dir) {
				return fmt.Errorf("chain inet %s %s does not drop forwarded IPv6 by %s %s (ruleset predates the IPv6 gate)", FilterTable, XtenantChain, dir, BridgeIface)
			}
		}
	}
	if err := d.verifyTagged(XtenantChain, IP6Rules(e)); err != nil {
		return fmt.Errorf("chain inet %s %s: %w", FilterTable, XtenantChain, err)
	}
	return nil
}

// verifyTagged reports whether CHAIN holds exactly one generation of guest
// IPv6 rules, the one `rules` produces: every one of them carrying its tag, and
// no rule carrying any other guest-IPv6 tag. Rule text varies by nft version,
// so the tag stands in for it; IP6Rules is what the unit tests pin.
func (d *Doc) verifyTagged(chain string, rules []string) error {
	return d.verifyTaggedPrefix(chain, ip6CommentPrefix, rules, IP6Tag)
}

// verifyTaggedPrefix is verifyTagged for any family of generation-tagged rules:
// those whose comment starts with prefix, tagged by tag(rules).
func (d *Doc) verifyTaggedPrefix(chain, prefix string, rules []string, tag func([]string) string) error {
	want := tag(rules)
	n := 0
	for _, it := range d.Nftables {
		if it.Rule == nil || it.Rule.Chain != chain || !strings.HasPrefix(it.Rule.Comment, prefix) {
			continue
		}
		if it.Rule.Comment != want {
			return fmt.Errorf("holds rules %q, want %q", it.Rule.Comment, want)
		}
		n++
	}
	if n != len(rules) {
		return fmt.Errorf("holds %d of the %d rules tagged %q", n, len(rules), want)
	}
	return nil
}

// hasIP6BridgeDrop reports whether CHAIN drops IPv6 whose DIR ("iifname" or
// "oifname") is the bridge.
func (d *Doc) hasIP6BridgeDrop(chain, dir string) bool {
	for _, it := range d.Nftables {
		if it.Rule == nil || it.Rule.Chain != chain {
			continue
		}
		ip6, onBridge, drops := false, false, false
		for _, e := range it.Rule.Expr {
			var m map[string]json.RawMessage
			if json.Unmarshal(e, &m) != nil {
				continue
			}
			if _, ok := m["drop"]; ok {
				drops = true
			}
			var match struct {
				Op   string `json:"op"`
				Left struct {
					Meta *struct {
						Key string `json:"key"`
					} `json:"meta"`
				} `json:"left"`
				Right string `json:"right"`
			}
			if raw, ok := m["match"]; !ok || json.Unmarshal(raw, &match) != nil || match.Op != "==" || match.Left.Meta == nil {
				continue
			}
			switch {
			case match.Left.Meta.Key == "nfproto" && match.Right == "ipv6":
				ip6 = true
			case match.Left.Meta.Key == dir && match.Right == BridgeIface:
				onBridge = true
			}
		}
		if ip6 && onBridge && drops {
			return true
		}
	}
	return false
}

// NeedsRebuild reports whether the bridge table exists but in a shape `add`
// cannot reconcile: a set with a different key type, or a chain with a
// different hook or priority. nft ERRORS on `add set`/`add chain` against an
// existing object with a different spec, so without an explicit
// delete-and-recreate branch a future schema change would fail the atomic
// transaction on every host and quarantine the fleet within one ticker cycle.
func NeedsRebuild(d *Doc) bool {
	for _, s := range []struct {
		name string
		want []string
	}{
		{SetTapIP, []string{"ifname", "ipv4_addr"}},
		{SetTapMAC, []string{"ifname", "ether_addr"}},
		{SetTapIP6, []string{"ifname", "ipv6_addr"}},
		{SetPeerPairs, []string{"ifname", "ifname"}},
	} {
		if got, ok := d.setKeyType(s.name); ok && !equalStrings(got, s.want) {
			return true
		}
	}
	for _, c := range []struct {
		name string
		hook string
		prio int
	}{
		{FwdChain, "forward", FwdPriority},
		{AntispoofChain, "prerouting", AntispoofPriority},
	} {
		hook, prio, exists, isBase := d.chainSpec(c.name)
		if exists && (!isBase || hook != c.hook || prio != c.prio) {
			return true
		}
	}
	return false
}

// XtenantChainNeedsRebuild reports whether pt_xtenant exists with the wrong
// spec, which `add chain` would refuse to correct.
func XtenantChainNeedsRebuild(d *Doc) bool {
	hook, prio, exists, isBase := d.chainSpec(XtenantChain)
	return exists && (!isBase || hook != "forward" || prio != XtenantPriority)
}

// ---------------------------------------------------------------------------
// Set reconciliation
// ---------------------------------------------------------------------------

// SetPlan is the work needed to make the two sets agree with the running VMs.
type SetPlan struct {
	AddIP  []Elem
	DelIP  []Elem
	AddMAC []Elem
	DelMAC []Elem
	// Uncovered lists bridge ports that have no tap_ip element and no entry in
	// the truth snapshot. While it is non-empty the caller MUST NOT arm
	// anti-spoof: those guests are alive on the bridge and would be blackholed.
	Uncovered []string
}

// Empty reports whether the plan changes nothing.
func (p SetPlan) Empty() bool {
	return len(p.AddIP)+len(p.DelIP)+len(p.AddMAC)+len(p.DelMAC) == 0
}

// Covered reports whether every pt-* port on the bridge is accounted for.
func (p SetPlan) Covered() bool { return len(p.Uncovered) == 0 }

// Reconcile computes the set deltas. It is AUTHORITATIVE PER TAP NAME, not
// add-only: an element whose TAP matches the truth but whose value does not is
// DELETED. That matters because a TAP name is derived from a control-plane
// supplied vsock cid and the resume path recreates the same name, while the IP
// comes from an independent recycling allocator. A stale (tap, oldIP) pair left
// behind would let that guest legally source-spoof an address a different
// tenant now owns, which is the exact hole this whole change closes.
//
// An element whose TAP is not in truth is deleted only if that TAP is also
// absent from the bridge's port list, so a TAP created mid-spawn but not yet
// registered in the vms map is never stripped.
func Reconcile(desired []Binding, actualIP, actualMAC []Elem, bridgePorts []string) SetPlan {
	var p SetPlan
	wantIP := map[string]string{}
	wantMAC := map[string]string{}
	for _, b := range desired {
		if b.Tap == "" {
			continue
		}
		if b.IP != "" {
			wantIP[b.Tap] = b.IP
		}
		if b.MAC != "" {
			wantMAC[b.Tap] = b.MAC
		}
	}
	ports := map[string]bool{}
	for _, port := range bridgePorts {
		ports[port] = true
	}

	haveIP := map[string]bool{}
	plan := func(want map[string]string, actual []Elem, add, del *[]Elem, note map[string]bool) {
		seen := map[string]bool{}
		for _, e := range actual {
			if note != nil {
				note[e.Tap] = true
			}
			v, inTruth := want[e.Tap]
			switch {
			case inTruth && strings.EqualFold(v, e.Val):
				seen[e.Tap] = true
			case inTruth:
				// Same TAP, different address: stale, and dangerous.
				*del = append(*del, e)
			case ports[e.Tap]:
				// Not in truth yet, but on the bridge right now: mid-spawn or a
				// clone still carrying its baked address. Leave it.
			default:
				*del = append(*del, e)
			}
		}
		taps := make([]string, 0, len(want))
		for tap := range want {
			taps = append(taps, tap)
		}
		sort.Strings(taps)
		for _, tap := range taps {
			if !seen[tap] {
				*add = append(*add, Elem{Tap: tap, Val: want[tap]})
			}
		}
	}
	plan(wantIP, actualIP, &p.AddIP, &p.DelIP, haveIP)
	plan(wantMAC, actualMAC, &p.AddMAC, &p.DelMAC, nil)

	// Coverage: every pt-* bridge port must end up with a tap_ip element,
	// either one that already exists or one this plan adds. recoverRunningVMs
	// can silently skip a VM whose probe timed out, and such a VM is alive, on
	// the bridge, and absent from the vms map.
	for _, port := range bridgePorts {
		if !strings.HasPrefix(port, "pt-") || port == BridgeIface {
			continue
		}
		if _, ok := wantIP[port]; ok {
			continue
		}
		if haveIP[port] {
			continue
		}
		p.Uncovered = append(p.Uncovered, port)
	}
	sort.Strings(p.Uncovered)
	return p
}

// ReconcileIP6 computes the tap_ip6 deltas. It follows Reconcile's rules
// exactly, against the IPv6 address each TAP's IPv4 binding derives, so the two
// sets can never disagree about which TAP owns which guest: a live TAP whose
// element names another address is corrected, and an element is dropped only
// once its TAP is gone from both the truth and the bridge.
//
// Coverage stays Reconcile's job. A TAP missing its IPv6 element loses IPv6
// only, never IPv4, so it is not a reason to disarm anti-spoof for everyone.
func ReconcileIP6(desired []Binding, actualIP6 []Elem, bridgePorts []string) (add, del []Elem) {
	want := map[string]string{}
	for _, b := range desired {
		if b.Tap == "" {
			continue
		}
		if v6, ok := GuestIP6(b.IP); ok {
			want[b.Tap] = v6
		}
	}
	ports := map[string]bool{}
	for _, port := range bridgePorts {
		ports[port] = true
	}
	seen := map[string]bool{}
	for _, e := range actualIP6 {
		v, inTruth := want[e.Tap]
		switch {
		case inTruth && v == canonicalIP6(e.Val):
			seen[e.Tap] = true
		case inTruth:
			del = append(del, e)
		case ports[e.Tap]:
			// Mid-spawn, or a clone still carrying its baked address. Leave it.
		default:
			del = append(del, e)
		}
	}
	taps := make([]string, 0, len(want))
	for tap := range want {
		taps = append(taps, tap)
	}
	sort.Strings(taps)
	for _, tap := range taps {
		if !seen[tap] {
			add = append(add, Elem{Tap: tap, Val: want[tap]})
		}
	}
	return add, del
}

func equalStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// ---------------------------------------------------------------------------
// Peer-pair reconciliation (infra/celld/PEERING.md)
// ---------------------------------------------------------------------------

// PeerGroup is one set of sandboxes the CONTROL PLANE has decided may talk to
// each other — in practice the cell runners of a single org on this host.
//
// The agent deliberately does not compute membership. It cannot see an org, a
// runtime or a sandbox state, and inferring any of those from a TAP name would
// be exactly the cross-tenant hole this package exists to close. The CP sends
// groups; the agent only turns them into elements and withdraws what is no
// longer sent.
type PeerGroup struct {
	// ID is opaque and used only for logging.
	ID      string
	Members []Binding
}

// PeerPlan is the work needed to make the peer sets agree with the CP's groups.
type PeerPlan struct {
	AddPairs []PeerElem // bridge peer_pairs: ifname . ifname
	DelPairs []PeerElem
	AddIPs   []PeerElem // inet peer_ips: ipv4_addr . ipv4_addr
	DelIPs   []PeerElem
}

// PeerElem is one ordered pair. Both directions are separate elements, because
// nft concatenations are ordered and a reply is a distinct forward decision.
type PeerElem struct{ A, B string }

// Empty reports whether the plan changes nothing.
func (p PeerPlan) Empty() bool {
	return len(p.AddPairs)+len(p.DelPairs)+len(p.AddIPs)+len(p.DelIPs) == 0
}

// AddPeerPairArgs / DelPeerPairArgs build the bridge-family element argv.
func AddPeerPairArgs(e PeerElem) []string {
	return []string{"add", "element", "bridge", BridgeTable, SetPeerPairs,
		fmt.Sprintf("{ %q . %q }", e.A, e.B)}
}
func DelPeerPairArgs(e PeerElem) []string {
	return []string{"delete", "element", "bridge", BridgeTable, SetPeerPairs,
		fmt.Sprintf("{ %q . %q }", e.A, e.B)}
}

// AddPeerIPArgs / DelPeerIPArgs build the routed-layer element argv.
func AddPeerIPArgs(e PeerElem) []string {
	return []string{"add", "element", "inet", FilterTable, SetPeerIPs,
		fmt.Sprintf("{ %s . %s }", e.A, e.B)}
}
func DelPeerIPArgs(e PeerElem) []string {
	return []string{"delete", "element", "inet", FilterTable, SetPeerIPs,
		fmt.Sprintf("{ %s . %s }", e.A, e.B)}
}

// DesiredPeerElems expands groups into the ordered pairs they authorise.
//
// Rules, all of them load-bearing:
//   - only members of the SAME group are paired; groups never cross
//   - both directions, as separate elements
//   - never a self-pair: a TAP talking to itself is not a thing, and emitting
//     one would put a wildcard-looking element in an allowlist
//   - a member missing its TAP (bridge layer) or IP (routed layer) is skipped
//     for that layer rather than guessed at
//   - a group of fewer than two usable members authorises nothing
//
// Output is sorted so a plan is deterministic and diffable.
func DesiredPeerElems(groups []PeerGroup) (pairs []PeerElem, ips []PeerElem) {
	seenPair := map[PeerElem]bool{}
	seenIP := map[PeerElem]bool{}
	for _, g := range groups {
		taps := make([]string, 0, len(g.Members))
		addrs := make([]string, 0, len(g.Members))
		for _, m := range g.Members {
			if m.Tap != "" {
				taps = append(taps, m.Tap)
			}
			if m.IP != "" {
				addrs = append(addrs, m.IP)
			}
		}
		emit := func(vals []string, seen map[PeerElem]bool, out *[]PeerElem) {
			for _, a := range vals {
				for _, b := range vals {
					if a == b { // no self-pair
						continue
					}
					e := PeerElem{A: a, B: b}
					if seen[e] {
						continue
					}
					seen[e] = true
					*out = append(*out, e)
				}
			}
		}
		emit(taps, seenPair, &pairs)
		emit(addrs, seenIP, &ips)
	}
	sortPeerElems(pairs)
	sortPeerElems(ips)
	return pairs, ips
}

func sortPeerElems(v []PeerElem) {
	sort.Slice(v, func(i, j int) bool {
		if v[i].A != v[j].A {
			return v[i].A < v[j].A
		}
		return v[i].B < v[j].B
	})
}

// ReconcilePeers computes the element deltas for both peer sets.
//
// AUTHORITATIVE, and fail-CLOSED in the direction that matters: any element the
// CP no longer authorises is DELETED, including every element when the CP sends
// no groups at all. There is no "leave it if we are unsure" branch here, and
// that asymmetry is deliberate — the anti-spoof reconciler tolerates an unknown
// TAP because deleting one would blackhole a live guest, whereas a stale peer
// element does the opposite: it keeps a hole open after the CP has closed it.
func ReconcilePeers(groups []PeerGroup, actualPairs, actualIPs []PeerElem) PeerPlan {
	wantPairs, wantIPs := DesiredPeerElems(groups)
	var p PeerPlan
	diff := func(want, actual []PeerElem, add, del *[]PeerElem) {
		w := make(map[PeerElem]bool, len(want))
		for _, e := range want {
			w[e] = true
		}
		have := make(map[PeerElem]bool, len(actual))
		for _, e := range actual {
			have[e] = true
			if !w[e] {
				*del = append(*del, e)
			}
		}
		for _, e := range want {
			if !have[e] {
				*add = append(*add, e)
			}
		}
		sortPeerElems(*add)
		sortPeerElems(*del)
	}
	diff(wantPairs, actualPairs, &p.AddPairs, &p.DelPairs)
	diff(wantIPs, actualIPs, &p.AddIPs, &p.DelIPs)
	return p
}
