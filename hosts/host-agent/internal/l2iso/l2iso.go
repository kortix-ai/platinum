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
// pt_xtenant also refuses to FORWARD any IPv6 to or from the bridge. Sandboxes
// have no IPv6 egress: there is no IPv6 NAT, and the provider drops any source
// that is not the host's own address. But every prod host runs with
// net.ipv6.conf.all.forwarding=1 and an accept-all forward path, so a guest
// that gives itself the HOST's IPv6 address and a route via the bridge
// link-local gets packets out (proven on dev 2026-10-08). That is one-way, and
// it bypasses everything above: anti-spoof binds IPv4 and ARP only, and every
// per-sandbox egress chain hooks on `ip saddr`. No guest flow can depend on it
// (replies land on the host), so the drop removes nothing that works.
package l2iso

import (
	"bytes"
	"encoding/json"
	"fmt"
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
	// CounterIP6Forward counts IPv6 the host refused to forward for a guest.
	// Nonzero means a guest tried to route IPv6 through the host.
	CounterIP6Forward = "c_ip6_fwd"
	CounterSpoofIP    = "c_spoof_ip"
	CounterSpoofARP   = "c_spoof_arp"
	CounterSpoofMAC   = "c_spoof_mac"
)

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
	p("add set bridge %s %s { type ifname . ifname ; }", BridgeTable, SetPeerPairs)
	for _, c := range []string{CounterXtenant, CounterPeer, CounterSpoofIP, CounterSpoofARP, CounterSpoofMAC} {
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
func L3Ruleset() string {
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
	// No IPv6 is forwarded for a guest, in either direction (see the package
	// comment). AFTER the peer accept, which matches IPv4 only, because
	// hasSetAcceptBeforeDrop reads the first drop as the end of the allowlist.
	for _, dir := range []string{"iifname", "oifname"} {
		p("add rule inet %s %s meta nfproto ipv6 %s %q counter name %s drop",
			FilterTable, XtenantChain, dir, BridgeIface, CounterIP6Forward)
	}
	p("add rule inet %s %s iifname %q oifname %q counter name %s drop",
		FilterTable, XtenantChain, BridgeIface, BridgeIface, CounterXtenantRouted)
	return b.String()
}

// AntispoofRules returns the bodies of the anti-spoof rules, i.e. everything
// after `add rule bridge pt_l2_v1 antispoof`. In audit mode the verdict is
// omitted so the rule only counts.
func AntispoofRules(mode Mode) []string {
	verdict := " drop"
	if mode == ModeAudit {
		verdict = ""
	}
	return []string{
		fmt.Sprintf("iifname %q ether type ip meta iifname . ip saddr != @%s counter name %s%s",
			TapPrefix, SetTapIP, CounterSpoofIP, verdict),
		fmt.Sprintf("iifname %q ether type arp meta iifname . arp saddr ip != @%s counter name %s%s",
			TapPrefix, SetTapIP, CounterSpoofARP, verdict),
		fmt.Sprintf("iifname %q meta iifname . ether saddr != @%s counter name %s%s",
			TapPrefix, SetTapMAC, CounterSpoofMAC, verdict),
	}
}

// AntispoofScript flushes the anti-spoof chain and re-adds the rules in ONE
// transaction, so the chain is never partially populated.
func AntispoofScript(mode Mode) string {
	var b strings.Builder
	fmt.Fprintf(&b, "flush chain bridge %s %s\n", BridgeTable, AntispoofChain)
	for _, r := range AntispoofRules(mode) {
		fmt.Fprintf(&b, "add rule bridge %s %s %s\n", BridgeTable, AntispoofChain, r)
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
func Document(mode Mode) string {
	return L2Ruleset() + AntispoofScript(mode) + L3Ruleset()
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
		Set *struct {
			Name string          `json:"name"`
			Type json.RawMessage `json:"type"`
			Elem []json.RawMessage
		} `json:"set"`
		Chain *struct {
			Name string `json:"name"`
			Type string `json:"type"`
			Hook string `json:"hook"`
			Prio *int   `json:"prio"`
		} `json:"chain"`
		Rule *struct {
			Chain string            `json:"chain"`
			Expr  []json.RawMessage `json:"expr"`
		} `json:"rule"`
	} `json:"nftables"`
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
		if it.Rule == nil || it.Rule.Chain != chain {
			continue
		}
		for _, e := range it.Rule.Expr {
			var m map[string]json.RawMessage
			if json.Unmarshal(e, &m) != nil {
				continue
			}
			if _, ok := m["drop"]; ok {
				return true
			}
		}
	}
	return false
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

// VerifyL3 reports whether the routed layer is present and correct.
func VerifyL3(d *Doc) error {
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
	for _, dir := range []string{"iifname", "oifname"} {
		if !d.hasIP6BridgeDrop(XtenantChain, dir) {
			return fmt.Errorf("chain inet %s %s does not drop forwarded IPv6 by %s %s (ruleset predates the IPv6 gate)", FilterTable, XtenantChain, dir, BridgeIface)
		}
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
