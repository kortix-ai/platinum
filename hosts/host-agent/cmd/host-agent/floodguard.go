package main

// Per-sandbox flood guard: packet-rate limits on what a guest SENDS, aimed at
// the traffic that gets a host reported for abuse (SYN, UDP and ICMP floods,
// connection sprays), not at bandwidth.
//
// A NIC bandwidth cap (PT_VM_NET_MBPS, vm_ratelimit.go) does little against a
// flood: under a 500 Mb/s cap a guest still sent about 300k 64-byte packets a
// second on the rig (the cap would allow ~1M). A flood is a packet rate, so this limits packet rates,
// per sandbox, from four host-agent env flags (/etc/platinum/host.env):
//
//	PT_VM_FLOOD_NEWCONN_PS  new connections/s a guest opens (tcp, udp, any protocol)
//	PT_VM_FLOOD_SYN_PS      TCP SYN packets/s (SYN without ACK, retransmits included)
//	PT_VM_FLOOD_UDP_PPS     UDP packets/s
//	PT_VM_FLOOD_ICMP_PPS    ICMP packets/s (ICMPv6 neighbour discovery and MLD excluded)
//	PT_VM_FLOOD_OTHER_PPS   packets/s that none of the kinds above see: every IP
//	                        protocol other than TCP, UDP and ICMP (GRE, ESP, SCTP,
//	                        raw protocols), and TCP/UDP/ICMP packets conntrack calls
//	                        invalid (a RST, FIN or odd-flag flood with no connection)
//	PT_VM_FLOOD_MODE        drop (default) | counter (observe: count what would be dropped, drop nothing).
//	                        drop drops only for sources anti-spoof pins to one TAP (below).
//
// A new connection is the FIRST packet of a conntrack entry (not yet
// confirmed), not every packet in state NEW: a send-only UDP stream (statsd,
// syslog) stays NEW for its whole life because nothing answers, and must count
// once, not per packet.
//
// Each limit is a token bucket of rate R/s holding 2R packets (two seconds),
// so a short legitimate burst, e.g. a package manager opening its connection
// pool, passes whole.
//
// WHAT THIS DOES NOT BOUND (the NIC caps still do):
//   - Volume of UDP or ICMP. The rules run after the host reassembles IP
//     fragments (defrag, priority -400), so one 64 KB datagram the guest sends
//     as ~45 fragments is ONE packet here and leaves the host as ~45 again. A
//     UDP limit of R pps passes up to R x 64 KB/s; only PT_VM_NET_MBPS (or a TX
//     cap) bounds UDP bandwidth.
//   - Packets inside one tracked TCP connection (an ACK or PSH flood on one
//     tuple that conntrack accepts as established). Each new tuple is a new
//     connection and counts against PT_VM_FLOOD_NEWCONN_PS.
// Raising a guest's TX cap therefore raises what it can flood, guard or not.
//
// Unset, empty or 0 is OFF. With every limit off the guard does not exist:
// no table, no rule, nothing evaluated per packet. A table left by an earlier
// run is deleted at startup (retried every self-heal until it is gone), so
// unsetting the flags and restarting the agent is the kill switch. A value that is not a whole number in range is OFF, and
// logged once. An unrecognised mode is counter (it never drops): a typo in a
// new limiter must not cut a tenant off.
//
// WHERE: a table of our own, inet pt_flood, one base chain on prerouting at
// priority -150: after conntrack (-200), so `ct state new` works and a dropped
// packet's conntrack entry is never confirmed (a SYN flood cannot fill the
// host's conntrack table); before the egress proxy's redirect (dstnat -100) and
// every forward filter, so a flood is dropped before anything else spends work
// on it. The egress meter (netmeter.go) counts at priority 50, so a dropped
// packet is never billed. Only packets arriving from the guest bridge are
// matched (iifname pt-br0): inbound traffic and the host's own are untouched.
// Every destination is covered, private ones included.
//
// IDENTITY AND ONE BUDGET PER SANDBOX: br_netfilter is off, so at the IP hooks
// every guest arrives on pt-br0, never on its TAP; the source address is the
// only thing that names the sandbox. A guest's IPv6 address is derived from
// its IPv4 one (l2iso.GuestIP6: the guest /64, then the IPv4 in the last 32
// bits), so every bucket is keyed by those 32 bits: the IPv4 source of an
// IPv4 packet (@nh,96,32), the last 32 bits of an IPv6 source in the guest
// /96 (@nh,160,32). IPv4 and IPv6 packets of one kind therefore drain ONE
// bucket per sandbox, and every hit is the sandbox's IPv4 address in the log.
// IPv6 from outside the guest /96 is not matched: anti-spoof only lets a TAP
// send from its derived address, and :: / fe80::/10 (open to every guest for
// neighbour discovery) are never forwarded. A bucket lives in a dynamic set,
// created on the sandbox's first packet and expiring a minute after its last;
// an address recycled to a new sandbox inherits at most that minute.
//
// DROP ONLY WHERE THE SOURCE IS PROVEN. Keying by address is only safe where
// the bridge's anti-spoof rules (l2iso) pin each TAP to its addresses. Where
// they do not (PT_L2_ISOLATION=audit, the chain not armed, or a bridge port
// exempted because it has no binding), one guest could send from a
// neighbour's address, drain the neighbour's bucket and get the neighbour's
// traffic dropped. So drop mode drops only for a source in @pinned: the IPv4
// addresses that exactly one TAP holds in tap_ip while anti-spoof is armed in
// enforce mode with no exempt port (antispoofPinnedSources). Every other
// over-limit packet is counted and logged, never dropped ("log-only"), and
// the log line, the heartbeat (metadata.floodGuard) and the startup log say
// so and why. @pinned follows anti-spoof: re-synced on every self-heal, and
// at once when anti-spoof's state changes or a TAP is bound (wakeFloodPin).
//
// OBSERVABILITY: every rule has two counters in drop mode, packets over the
// limit and packets dropped, and every over-limit packet also counts against
// its sandbox in @hit. The agent logs, each minute, which sandboxes went
// over, by how many packets, and whether they were dropped or only counted.
//
// ROLLBACK: with every limit off, a table an earlier run left is deleted at
// startup, and the self-heal loop keeps retrying until a listing shows it
// gone: a failed delete must not leave drop rules in force.
//
// Every nft failure here is logged and swallowed: the guard must never fail a
// create or the agent's start.

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log"
	"net/netip"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

const (
	floodTable = "pt_flood"
	floodChain = "ptf_pre"
	floodPrio  = -150

	envFloodNewConn = "PT_VM_FLOOD_NEWCONN_PS"
	envFloodSyn     = "PT_VM_FLOOD_SYN_PS"
	envFloodUDP     = "PT_VM_FLOOD_UDP_PPS"
	envFloodICMP    = "PT_VM_FLOOD_ICMP_PPS"
	envFloodOther   = "PT_VM_FLOOD_OTHER_PPS"
	envFloodMode    = "PT_VM_FLOOD_MODE"

	floodModeDrop    = "drop"
	floodModeCounter = "counter"

	// Above this a value is refused (OFF): far past any NIC's packet rate.
	floodMaxRate = 100_000_000
	// The bucket holds this many seconds of the rate.
	floodBurstSeconds = 2
	// A guest's bucket is forgotten this long after its last packet of the kind.
	floodElemTimeout = "1m"
	// Over-limit tallies are kept this long after a guest's last over-limit packet.
	floodHitTimeout = "10m"
	floodSetSize    = 65536

	// The rule shape's version, in every comment: a new shape rebuilds the table.
	floodVersion = "v2"
	// floodHitSet tallies over-limit packets per sandbox; floodPinnedSet holds
	// the sources drop mode may drop for.
	floodHitSet    = "hit"
	floodPinnedSet = "pinned"
	// A bucket set is this plus its kind: a bare "udp" or "icmp" is an nft
	// keyword and fails the whole script (seen on nft 1.0.9).
	floodBucketPrefix = "bk_"
	// The sandbox key: an IPv4 packet's source, or the last 32 bits of a
	// guest IPv6 source (its IPv4 address, l2iso.GuestIP6).
	floodKey4    = "@nh,96,32"
	floodKey6    = "@nh,160,32"
	floodKeyType = "typeof " + floodKey4
)

// floodGuest6 is the guest IPv6 /96 whose last 32 bits are a guest's IPv4.
var floodGuest6 = netip.PrefixFrom(netip.MustParsePrefix(l2iso.GuestPrefix6).Addr(), 96)

// floodLimits is one host's per-sandbox packet-rate limits. A zero field is no
// limit.
type floodLimits struct {
	NewConnPS uint64
	SynPS     uint64
	UDPPPS    uint64
	ICMPPPS   uint64
	OtherPPS  uint64
	Mode      string // floodModeDrop or floodModeCounter
}

func (l floodLimits) enabled() bool {
	return l.NewConnPS > 0 || l.SynPS > 0 || l.UDPPPS > 0 || l.ICMPPPS > 0 || l.OtherPPS > 0
}

// floodLimitsFromEnv reads the flags. Read at startup only: a change to
// host.env takes effect at the agent's next restart.
func floodLimitsFromEnv() floodLimits {
	l := floodLimits{
		NewConnPS: vmRateEnv(envFloodNewConn, floodMaxRate),
		SynPS:     vmRateEnv(envFloodSyn, floodMaxRate),
		UDPPPS:    vmRateEnv(envFloodUDP, floodMaxRate),
		ICMPPPS:   vmRateEnv(envFloodICMP, floodMaxRate),
		OtherPPS:  vmRateEnv(envFloodOther, floodMaxRate),
	}
	switch raw := strings.ToLower(strings.TrimSpace(os.Getenv(envFloodMode))); raw {
	case "", floodModeDrop:
		l.Mode = floodModeDrop
	case floodModeCounter:
		l.Mode = floodModeCounter
	default:
		l.Mode = floodModeCounter
		if l.enabled() {
			log.Printf("[floodguard] %s=%q is not drop or counter: counting only, nothing is dropped", envFloodMode, raw)
		}
	}
	return l
}

// floodRule is one rule of the chain with the comment the self-heal compares
// against. The comment carries the rate, mode and shape version, so a changed
// flag is a changed comment and the chain is rebuilt. set is the bucket set
// the rule updates: every rule of one kind, IPv4 and IPv6, shares it.
type floodRule struct{ comment, body, set string }

// floodRules is the chain's rule set, in order; nil when every limit is off.
func floodRules(l floodLimits) []floodRule {
	if !l.enabled() {
		return nil
	}
	m := "d"
	if l.Mode != floodModeDrop {
		m = "c"
	}
	in := fmt.Sprintf(`iifname "%s"`, bridgeName)
	var out []floodRule
	// rule is the rule's name in its comment; kind names its bucket set.
	add := func(rule, kind string, rate uint64, fam, match string) {
		if rate == 0 {
			return
		}
		key, sfx := floodKey4, "4"
		if fam == "ip6" {
			key, sfx = floodKey6, "6"
		}
		// Over the limit: tally it, count it, and in drop mode drop it only
		// when anti-spoof pins the source to one TAP.
		verdict := ""
		if l.Mode == floodModeDrop {
			verdict = fmt.Sprintf(" %s @%s counter drop", key, floodPinnedSet)
		}
		out = append(out, floodRule{
			comment: fmt.Sprintf("ptf-%s%s-%d-%s-%s", rule, sfx, rate, m, floodVersion),
			set:     floodBucketPrefix + kind,
			body: fmt.Sprintf("%s %s update @%s { %s limit rate over %d/second burst %d packets } update @%s { %s } counter%s",
				in, match, floodBucketPrefix+kind, key, rate, rate*floodBurstSeconds, floodHitSet, key, verdict),
		})
	}
	for _, fam := range []string{"ip", "ip6"} {
		nf := "meta nfproto ipv4"
		icmp := nf + " meta l4proto icmp"
		known := "{ tcp, udp, icmp }"
		if fam == "ip6" {
			// Only the guest /96: its last 32 bits name the sandbox. Anti-spoof
			// lets a TAP send IPv6 only from its derived address or from ::
			// and fe80::/10, which are never forwarded off the host.
			nf = "meta nfproto ipv6 ip6 saddr " + floodGuest6.String()
			icmp = nf + " meta l4proto ipv6-icmp icmpv6 type != { nd-router-solicit, nd-neighbor-solicit, nd-neighbor-advert, mld-listener-report, mld2-listener-report }"
			known = "{ tcp, udp, ipv6-icmp }"
		}
		add("nc", "nc", l.NewConnPS, fam, nf+" ct state new ct status & confirmed == 0")
		add("syn", "syn", l.SynPS, fam, nf+" tcp flags & (syn | ack) == syn")
		add("udp", "udp", l.UDPPPS, fam, nf+" meta l4proto udp")
		add("icmp", "icmp", l.ICMPPPS, fam, icmp)
		// Two rules, one bucket; a packet matches at most one of them.
		add("oth", "oth", l.OtherPPS, fam, nf+" meta l4proto != "+known)
		add("inv", "oth", l.OtherPPS, fam, nf+" meta l4proto "+known+" ct state invalid")
	}
	return out
}

// floodNftScript is the nft -f script that (re)builds the whole table in one
// transaction: `add` then `delete` makes the delete safe when the table is
// absent. Only called when the table is missing or differs from the wanted
// shape; the buckets restart full and @pinned restarts empty (log-only until
// floodSyncPinned fills it, in the same self-heal pass).
func floodNftScript(l floodLimits) string {
	rules := floodRules(l)
	if len(rules) == 0 {
		return ""
	}
	t := "inet " + floodTable
	var b strings.Builder
	fmt.Fprintf(&b, "add table %s\ndelete table %s\nadd table %s\n", t, t, t)
	sets := map[string]bool{}
	for _, r := range rules {
		sets[r.set] = true
	}
	names := make([]string, 0, len(sets))
	for s := range sets {
		names = append(names, s)
	}
	sort.Strings(names)
	for _, s := range names {
		fmt.Fprintf(&b, "add set %s %s { %s; size %d; flags dynamic,timeout; timeout %s; }\n", t, s, floodKeyType, floodSetSize, floodElemTimeout)
	}
	fmt.Fprintf(&b, "add set %s %s { %s; size %d; flags dynamic,timeout; timeout %s; counter; }\n", t, floodHitSet, floodKeyType, floodSetSize, floodHitTimeout)
	fmt.Fprintf(&b, "add set %s %s { %s; size %d; }\n", t, floodPinnedSet, floodKeyType, floodSetSize)
	fmt.Fprintf(&b, "add chain %s %s { type filter hook prerouting priority %d; policy accept; }\n", t, floodChain, floodPrio)
	for _, r := range rules {
		fmt.Fprintf(&b, "add rule %s %s %s comment \"%s\"\n", t, floodChain, r.body, r.comment)
	}
	return b.String()
}

// floodPinnedScript makes @pinned hold exactly addrs, in one transaction.
func floodPinnedScript(addrs []string) string {
	t := "inet " + floodTable
	var b strings.Builder
	fmt.Fprintf(&b, "flush set %s %s\n", t, floodPinnedSet)
	var vals []string
	for _, a := range addrs {
		if v, ok := floodKeyOf(a); ok {
			vals = append(vals, v)
		}
	}
	if len(vals) > 0 {
		fmt.Fprintf(&b, "add element %s %s { %s }\n", t, floodPinnedSet, strings.Join(vals, ", "))
	}
	return b.String()
}

// floodKeyOf is an IPv4 address as the sets' 32-bit key, for nft input.
func floodKeyOf(v4 string) (string, bool) {
	a, err := netip.ParseAddr(strings.TrimSpace(v4))
	if err != nil || !a.Is4() {
		return "", false
	}
	b := a.As4()
	return fmt.Sprintf("0x%02x%02x%02x%02x", b[0], b[1], b[2], b[3]), true
}

// floodAddrOf turns a set element as nft lists it back into the sandbox's
// IPv4 address: the 32-bit key is a JSON number; a guest IPv6 address (a
// table from before the shared key) maps to its IPv4 one.
func floodAddrOf(raw json.RawMessage) string {
	var n uint64
	if json.Unmarshal(raw, &n) == nil {
		if n > 0xffffffff {
			return ""
		}
		return netip.AddrFrom4([4]byte{byte(n >> 24), byte(n >> 16), byte(n >> 8), byte(n)}).String()
	}
	var s string
	if json.Unmarshal(raw, &s) != nil {
		return ""
	}
	if a, err := netip.ParseAddr(s); err == nil && a.Is6() && floodGuest6.Contains(a) {
		b := a.As16()
		return netip.AddrFrom4([4]byte{b[12], b[13], b[14], b[15]}).String()
	}
	return s
}

// floodState is what the agent reads back from `nft -j list table inet pt_flood`.
type floodState struct {
	chainOK  bool
	comments []string          // rule comments in chain order
	hits     map[string]uint64 // sandbox IPv4 -> over-limit packets (@hit)
	over     map[string]uint64 // rule comment -> over-limit packets
	dropped  map[string]uint64 // rule comment -> packets dropped
	pinned   map[string]bool   // @pinned, as sandbox IPv4 addresses
}

func parseFloodState(out []byte) (*floodState, error) {
	var doc struct {
		Nftables []map[string]json.RawMessage `json:"nftables"`
	}
	if err := json.Unmarshal(out, &doc); err != nil {
		return nil, err
	}
	st := &floodState{hits: map[string]uint64{}, over: map[string]uint64{}, dropped: map[string]uint64{}, pinned: map[string]bool{}}
	for _, obj := range doc.Nftables {
		if raw, ok := obj["chain"]; ok {
			var c struct {
				Name, Type, Hook string
				Prio             int
			}
			if json.Unmarshal(raw, &c) == nil && c.Name == floodChain {
				st.chainOK = c.Type == "filter" && c.Hook == "prerouting" && c.Prio == floodPrio
			}
		}
		if raw, ok := obj["rule"]; ok {
			var r struct {
				Chain   string            `json:"chain"`
				Comment string            `json:"comment"`
				Expr    []json.RawMessage `json:"expr"`
			}
			if json.Unmarshal(raw, &r) == nil && r.Chain == floodChain {
				st.comments = append(st.comments, r.Comment)
				// The first counter is every over-limit packet, the second
				// (drop mode) the ones dropped.
				n := 0
				for _, e := range r.Expr {
					var c struct {
						Counter *struct{ Packets uint64 } `json:"counter"`
					}
					if json.Unmarshal(e, &c) != nil || c.Counter == nil {
						continue
					}
					if n == 0 {
						st.over[r.Comment] = c.Counter.Packets
					} else {
						st.dropped[r.Comment] = c.Counter.Packets
					}
					n++
				}
			}
		}
		if raw, ok := obj["set"]; ok {
			var s struct {
				Name string            `json:"name"`
				Elem []json.RawMessage `json:"elem"`
			}
			if json.Unmarshal(raw, &s) != nil {
				continue
			}
			switch s.Name {
			case floodPinnedSet:
				for _, e := range s.Elem {
					if a := floodAddrOf(e); a != "" {
						st.pinned[a] = true
					}
				}
			case floodHitSet, "hit4", "hit6": // hit4/hit6: a table from before the shared key
				for _, e := range s.Elem {
					var el struct {
						Elem struct {
							Val     json.RawMessage           `json:"val"`
							Counter *struct{ Packets uint64 } `json:"counter"`
						} `json:"elem"`
					}
					if json.Unmarshal(e, &el) != nil || el.Elem.Counter == nil {
						continue
					}
					if a := floodAddrOf(el.Elem.Val); a != "" {
						st.hits[a] += el.Elem.Counter.Packets
					}
				}
			}
		}
	}
	return st, nil
}

// floodStatus is the heartbeat's metadata.floodGuard: whether the guard is on,
// whether drop mode actually drops and for how many sources, and why not.
type floodStatus struct {
	On   bool   `json:"on"`
	Mode string `json:"mode,omitempty"` // drop | counter, as configured
	// Pinned is how many sources drop mode drops for; LogOnly how many running
	// sandboxes it only counts, because anti-spoof does not pin their address.
	Pinned  int `json:"pinned"`
	LogOnly int `json:"logOnly"`
	// Reason says why drop mode drops for nobody ("" when it is armed).
	Reason  string `json:"reason,omitempty"`
	Over    uint64 `json:"overPackets"`
	Dropped uint64 `json:"droppedPackets"`
	// RemovePending: the guard is off and a table an earlier run left may
	// still be installed (its removal is retried every self-heal).
	RemovePending bool `json:"removePending,omitempty"`
}

var flood = struct {
	sync.Mutex
	limits        floodLimits
	loaded        bool
	removePending bool
	lastHits      map[string]uint64
	status        floodStatus
	pinWhy        string // the last logged reason drop mode is not armed ("" armed)
	pinLogged     bool
}{lastHits: map[string]uint64{}}

// floodPinMu serialises @pinned writes (self-heal loop and wake goroutine).
var floodPinMu sync.Mutex

// floodPinWake asks for @pinned to be re-synced now: anti-spoof's state
// changed or a TAP was bound. Buffered 1, sent without blocking, read only
// while the guard runs in drop mode.
var floodPinWake = make(chan struct{}, 1)

// wakeFloodPin is safe to call with l2Mu held: it never blocks.
func wakeFloodPin() {
	select {
	case floodPinWake <- struct{}{}:
	default:
	}
}

func floodStatusSnapshot() floodStatus {
	flood.Lock()
	defer flood.Unlock()
	return flood.status
}

func floodListState() (*floodState, bool, error) {
	out, err := meterNft("", "-j", "list", "table", "inet", floodTable)
	if err != nil {
		if bytes.Contains(out, []byte("No such file")) {
			return nil, false, nil
		}
		return nil, false, fmt.Errorf("list %s: %w: %s", floodTable, err, bytes.TrimSpace(out))
	}
	st, err := parseFloodState(out)
	return st, err == nil, err
}

// floodGuardStart reads the flags once and installs the table, or removes a
// table an earlier run left when every limit is now off. Called once at
// startup, after the network is up and anti-spoof has been armed.
func floodGuardStart() {
	l := floodLimitsFromEnv()
	flood.Lock()
	flood.limits, flood.loaded = l, true
	flood.removePending = !l.enabled()
	flood.status = floodStatus{On: l.enabled()}
	if l.enabled() {
		flood.status.Mode = l.Mode
	}
	flood.Unlock()
	if !l.enabled() {
		floodGuardReconcile()
		return
	}
	log.Printf("[floodguard] on, mode=%s: per sandbox newconn=%d/s syn=%d/s udp=%d pkt/s icmp=%d pkt/s other=%d pkt/s (0 = no limit, burst %ds, one budget across IPv4 and IPv6)",
		l.Mode, l.NewConnPS, l.SynPS, l.UDPPPS, l.ICMPPPS, l.OtherPPS, floodBurstSeconds)
	if l.Mode == floodModeDrop {
		go func() {
			defer guard("floodPin")
			for range floodPinWake {
				floodSyncPinned(nil)
			}
		}()
	}
	floodGuardReconcile()
}

// floodRemoveStale deletes a table an earlier run left while every limit is
// off, and clears removePending only once a listing shows it gone.
func floodRemoveStale() {
	_, exists, err := floodListState()
	if err != nil {
		log.Printf("[floodguard] WARN off, cannot tell whether table inet %s is gone: %v (retrying)", floodTable, err)
		return
	}
	if exists {
		if out, err := meterNft("", "delete", "table", "inet", floodTable); err != nil {
			log.Printf("[floodguard] WARN off, remove table inet %s: %v: %s (retrying)", floodTable, err, bytes.TrimSpace(out))
			return
		}
		if _, exists, err = floodListState(); err != nil || exists {
			log.Printf("[floodguard] WARN off, table inet %s still listed after delete (err=%v, retrying)", floodTable, err)
			return
		}
		log.Printf("[floodguard] off: removed table inet %s left by an earlier run", floodTable)
	}
	flood.Lock()
	flood.removePending = false
	flood.status.RemovePending = false
	flood.Unlock()
}

// floodGuardReconcile repairs the table when it is missing or differs, keeps
// @pinned in step with anti-spoof, and logs which sandboxes went over a limit
// since the last call. While every limit is off it only finishes removing a
// table an earlier run left, and is a no-op once that is gone. Called from the
// agent's 60 s self-heal loop.
func floodGuardReconcile() {
	flood.Lock()
	l, loaded, pending := flood.limits, flood.loaded, flood.removePending
	flood.status.RemovePending = pending
	flood.Unlock()
	if !loaded {
		return
	}
	if !l.enabled() {
		if pending {
			floodRemoveStale()
		}
		return
	}
	want := floodRules(l)
	st, exists, err := floodListState()
	if err != nil {
		log.Printf("[floodguard] WARN %v", err)
	}
	if !exists || !floodMatches(st, want) {
		if out, err := meterNft(floodNftScript(l), "-f", "-"); err != nil {
			log.Printf("[floodguard] WARN install: %v: %s", err, bytes.TrimSpace(out))
			return
		}
		log.Printf("[floodguard] table inet %s installed/repaired (%d rules)", floodTable, len(want))
		flood.Lock()
		flood.lastHits = map[string]uint64{}
		flood.Unlock()
		floodSyncPinned(nil)
		return
	}
	floodSyncPinned(st)
	floodLogHits(st)
}

func floodMatches(st *floodState, want []floodRule) bool {
	if st == nil || !st.chainOK || len(st.comments) != len(want) {
		return false
	}
	for i, r := range want {
		if st.comments[i] != r.comment {
			return false
		}
	}
	return true
}

// floodSyncPinned makes @pinned hold exactly the sources anti-spoof pins now
// (none outside drop mode), and records the status. st is a listing taken
// this pass, or nil to list now.
func floodSyncPinned(st *floodState) {
	flood.Lock()
	l := flood.limits
	flood.Unlock()
	if !l.enabled() {
		return
	}
	floodPinMu.Lock()
	defer floodPinMu.Unlock()
	if st == nil {
		var exists bool
		var err error
		if st, exists, err = floodListState(); err != nil || !exists {
			return // the self-heal loop installs it, then calls back
		}
	}
	var want []string
	why := "mode=counter, nothing is dropped"
	if l.Mode == floodModeDrop {
		want, why = antispoofPinnedSources()
	}
	wantSet := make(map[string]bool, len(want))
	for _, a := range want {
		wantSet[a] = true
	}
	same := len(wantSet) == len(st.pinned)
	for a := range st.pinned {
		same = same && wantSet[a]
	}
	if !same {
		if out, err := meterNft(floodPinnedScript(want), "-f", "-"); err != nil {
			// What is installed is unknown: @pinned may still hold a source
			// that is no longer pinned. Flushing alone is the safe direction.
			log.Printf("[floodguard] WARN sync @%s: %v: %s", floodPinnedSet, err, bytes.TrimSpace(out))
			if out, ferr := meterNft(floodPinnedScript(nil), "-f", "-"); ferr != nil {
				log.Printf("[floodguard] WARN flush @%s: %v: %s (retrying)", floodPinnedSet, ferr, bytes.TrimSpace(out))
			}
			want, why = nil, "the pinned set could not be written ("+err.Error()+")"
			wantSet = map[string]bool{}
		}
	}
	// How many running sandboxes are only counted.
	logOnly := 0
	vmsMu.Lock()
	for _, v := range vms {
		if v != nil && v.ip != "" && !wantSet[v.ip] {
			logOnly++
		}
	}
	vmsMu.Unlock()
	var over, dropped uint64
	for _, n := range st.over {
		over += n
	}
	for _, n := range st.dropped {
		dropped += n
	}
	flood.Lock()
	defer flood.Unlock()
	flood.status.Pinned, flood.status.LogOnly, flood.status.Reason = len(wantSet), logOnly, why
	flood.status.Over, flood.status.Dropped = over, dropped
	if !flood.pinLogged || why != flood.pinWhy {
		flood.pinLogged, flood.pinWhy = true, why
		if why == "" {
			log.Printf("[floodguard] drop mode armed: over-limit packets are dropped for the %d sources anti-spoof pins to one TAP; any other source is only counted", len(wantSet))
		} else {
			log.Printf("[floodguard] LOG-ONLY, drop mode not armed: %s. Over-limit packets are counted and logged; nothing is dropped", why)
		}
	}
}

// floodLogHits logs each sandbox whose over-limit tally grew, with the
// sandbox holding the address now and whether its packets were dropped.
func floodLogHits(st *floodState) {
	if st == nil {
		return
	}
	owner := map[string]string{}
	vmsMu.Lock()
	for id, v := range vms {
		if v != nil && v.ip != "" {
			owner[v.ip] = id
		}
	}
	vmsMu.Unlock()
	flood.Lock()
	defer flood.Unlock()
	addrs := make([]string, 0, len(st.hits))
	for a := range st.hits {
		addrs = append(addrs, a)
	}
	sort.Strings(addrs)
	next := make(map[string]uint64, len(st.hits))
	for _, a := range addrs {
		n := st.hits[a]
		next[a] = n
		prev, seen := flood.lastHits[a]
		if seen && n <= prev {
			continue
		}
		if seen {
			n -= prev
		}
		who := owner[a]
		if who == "" {
			who = "unknown sandbox"
		}
		what := "dropped (mode=drop)"
		switch {
		case flood.limits.Mode != floodModeDrop:
			what = "counted only (mode=counter)"
		case !st.pinned[a]:
			what = "counted only, NOT dropped (log-only: anti-spoof does not pin this source to one TAP)"
		}
		log.Printf("[floodguard] %s (%s) went over a packet-rate limit: %s packets over, %s", who, a, strconv.FormatUint(n, 10), what)
	}
	flood.lastHits = next
}
