package main

// Guest IPv6 egress (Linux-only glue; the rules live in internal/l2iso).
//
// A guest's IPv6 address is derived from its IPv4 one inside a private /64
// (l2iso.GuestIP6), configured at boot from the kernel command line and on a
// clone by reconfigure_net, and masqueraded to the host's own address on the
// way out. The address is a ULA on purpose: guests keep preferring IPv4 for
// every destination that has both, so only IPv6-only destinations change (they
// work instead of failing). See the l2iso package comment for why.
//
// Whether this host forwards guest IPv6 is decided every 30s, in
// ensureL2Isolation, and it is ON only when ALL of these hold:
//
//   - PT_GUEST_IPV6 is not 0/off (the kill switch);
//   - net.ipv6.conf.all.forwarding=1 (prod sets it in 99-platinum-kspp.conf);
//   - the host has an IPv6 default route, AND the route's interface holds a
//     global unicast address (2000::/3) to masquerade to. A provider can send
//     router advertisements with no prefix to autoconfigure, which leaves a
//     default route and only link-local addresses: masquerade then has nothing
//     to rewrite to, the packets vanish upstream, and every IPv6 connect in a
//     guest hangs until it times out instead of failing over to IPv4. Once
//     seen, the uplink is remembered for the life of the process: the route is
//     learned from router advertisements with a lifetime of seconds, and a
//     missed one must not flap every guest's IPv6;
//   - every recovered sandbox's egress policy has been re-applied, OR the
//     kernel already holds the ON rules (this agent restarted over a host an
//     IPv6-aware agent programmed). A sandbox with a policy gets no IPv6, and
//     that refusal lives in its per-sandbox chain (egress.go), which an agent
//     from before guest IPv6 never wrote. Until the policy is re-applied, ON
//     would let such a sandbox route IPv6 around its policy.
//
// OFF keeps the #1490 behaviour: nothing is forwarded, and a guest that still
// holds an address (it resumed here from a host with IPv6) is refused with an
// ICMPv6 error so its connect fails at once rather than timing out.

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log"
	"net/netip"
	"os"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

// Injection points. Swapped in tests; never reassigned at runtime.
var (
	// detectIP6Uplink reports the interface of the host's IPv6 default route,
	// or "" and why there is none.
	detectIP6Uplink = detectIP6UplinkLive
	// runIP runs one `ip` command.
	runIP = func(args ...string) ([]byte, error) {
		return exec.Command("ip", args...).CombinedOutput()
	}
	ip6ForwardingPath = "/proc/sys/net/ipv6/conf/all/forwarding"
)

// egressRecovered flips once recoverEgressPolicies has run (main.go 1.51).
var egressRecovered atomic.Bool

// guestIP6Status is the heartbeat's view, and what every boot reads.
type guestIP6Status struct {
	On     bool   `json:"on"`
	Uplink string `json:"uplink,omitempty"`
	// Reason says why it is off.
	Reason string `json:"reason,omitempty"`
}

var (
	guestIP6Mu      sync.RWMutex
	guestIP6Current guestIP6Status
	// guestIP6Uplink is the last uplink seen (sticky, see the file comment).
	// l2Mu guards it.
	guestIP6Uplink string
)

func guestIP6Snapshot() guestIP6Status {
	guestIP6Mu.RLock()
	defer guestIP6Mu.RUnlock()
	return guestIP6Current
}

func setGuestIP6Status(s guestIP6Status) {
	guestIP6Mu.Lock()
	prev := guestIP6Current
	guestIP6Current = s
	guestIP6Mu.Unlock()
	if prev != s {
		if s.On {
			log.Printf("[host-agent] guest IPv6: ON via %s (new boots get %s, masqueraded)", s.Uplink, l2iso.GuestPrefix6)
		} else {
			log.Printf("[host-agent] guest IPv6: OFF (%s)", s.Reason)
		}
	}
}

func guestIP6Disabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("PT_GUEST_IPV6"))) {
	case "0", "off", "false", "no":
		return true
	}
	return false
}

// detectIP6UplinkLive reads the IPv6 default route.
func detectIP6UplinkLive() (string, string) {
	out, err := runIP("-6", "-j", "route", "show", "default")
	if err != nil {
		return "", fmt.Sprintf("ip -6 route: %v", err)
	}
	var routes []struct {
		Dev string `json:"dev"`
	}
	if err := json.Unmarshal(bytes.TrimSpace(out), &routes); err != nil {
		return "", fmt.Sprintf("ip -6 route: %v", err)
	}
	why := "no IPv6 default route"
	for _, r := range routes {
		if r.Dev == "" || r.Dev == l2iso.BridgeIface {
			continue
		}
		ok, err := hasGlobalIP6(r.Dev)
		if err != nil {
			why = fmt.Sprintf("ip -6 addr %s: %v", r.Dev, err)
			continue
		}
		if ok {
			return r.Dev, ""
		}
		why = fmt.Sprintf("IPv6 default route via %s, but %s has no global IPv6 address", r.Dev, r.Dev)
	}
	return "", why
}

// hasGlobalIP6 reports whether dev holds a usable global unicast IPv6
// address (2000::/3, not tentative or failed duplicate detection). ULAs and
// link-local addresses do not count: masquerading to them reaches nothing.
func hasGlobalIP6(dev string) (bool, error) {
	out, err := runIP("-6", "-j", "addr", "show", "dev", dev, "scope", "global")
	if err != nil {
		return false, err
	}
	var links []struct {
		AddrInfo []struct {
			Family    string `json:"family"`
			Local     string `json:"local"`
			Tentative bool   `json:"tentative"`
			DadFailed bool   `json:"dadfailed"`
		} `json:"addr_info"`
	}
	if err := json.Unmarshal(bytes.TrimSpace(out), &links); err != nil {
		return false, err
	}
	for _, l := range links {
		for _, a := range l.AddrInfo {
			if a.Family != "inet6" || a.Tentative || a.DadFailed {
				continue
			}
			ip, err := netip.ParseAddr(a.Local)
			if err == nil && globalUnicast6.Contains(ip) {
				return true, nil
			}
		}
	}
	return false, nil
}

var globalUnicast6 = netip.MustParsePrefix("2000::/3")

// wantGuestIP6 decides the target state from the host alone (no nft). Caller
// holds l2Mu. The policy-readiness half is applied by ensureL2Isolation, which
// can see what the kernel already holds.
func wantGuestIP6() (l2iso.IP6Egress, string) {
	if guestIP6Disabled() {
		return l2iso.IP6Egress{}, "disabled by PT_GUEST_IPV6"
	}
	if b, err := os.ReadFile(ip6ForwardingPath); err != nil || strings.TrimSpace(string(b)) != "1" {
		return l2iso.IP6Egress{}, "net.ipv6.conf.all.forwarding is not 1"
	}
	up, why := detectIP6Uplink()
	switch {
	case up != "" && !l2iso.ValidUplink(up):
		return l2iso.IP6Egress{}, fmt.Sprintf("uplink name %q is not usable in a rule", up)
	case up != "":
		guestIP6Uplink = up
	case guestIP6Uplink == "":
		return l2iso.IP6Egress{}, why
	}
	return l2iso.IP6Egress{Uplink: guestIP6Uplink}, ""
}

// egressPoliciesSettled reports whether every recovered sandbox's egress
// policy is back in the kernel (see the file comment).
func egressPoliciesSettled() bool {
	return egressRecovered.Load() && !policyHydrationPending()
}

// ensureNat6 makes table ip6 pt_nat6 masquerade the guest prefix out uplink.
// Caller holds l2Mu.
func ensureNat6(uplink string) error {
	if l2iso.VerifyNat6(listTable("ip6", l2iso.Nat6Table), uplink) == nil {
		return nil
	}
	if out, err := runNftScript(l2iso.Nat6Ruleset(uplink)); err != nil {
		return fmt.Errorf("apply %s: %w: %s", l2iso.Nat6Table, err, bytes.TrimSpace(out))
	}
	if err := l2iso.VerifyNat6(listTable("ip6", l2iso.Nat6Table), uplink); err != nil {
		return fmt.Errorf("%s not present after apply: %w", l2iso.Nat6Table, err)
	}
	log.Printf("[host-agent] guest IPv6: masquerade installed (%s -> %s)", l2iso.GuestPrefix6, uplink)
	return nil
}

// removeNat6 drops the masquerade when guest IPv6 is off. Best effort: with
// pt_xtenant refusing everything, a leftover table translates nothing.
func removeNat6() {
	if len(listTable("ip6", l2iso.Nat6Table).Nftables) == 0 {
		return
	}
	if out, err := runNft("delete", "table", "ip6", l2iso.Nat6Table); err != nil {
		log.Printf("[host-agent] WARN guest IPv6: delete %s: %v: %s", l2iso.Nat6Table, err, bytes.TrimSpace(out))
	}
}

// ensureBridgeGateway6 keeps the guests' IPv6 next hop on the bridge. It stays
// while guest IPv6 is merely OFF, so a guest that holds an address still gets
// its ICMPv6 refusal at once instead of three seconds of failed neighbour
// discovery; it goes only with the kill switch. Best effort: the bridge may not
// exist yet, and this runs every 30s.
func ensureBridgeGateway6(want bool) {
	out, err := runIP("-6", "-j", "addr", "show", "dev", l2iso.BridgeIface)
	if err != nil {
		return // no bridge yet
	}
	has := bytes.Contains(out, []byte(`"local":"`+l2iso.GatewayIP6+`"`))
	addr := fmt.Sprintf("%s/%d", l2iso.GatewayIP6, l2iso.GuestPrefixLen6)
	switch {
	case want && !has:
		// nodad: the address is ours by construction, and DAD would hold it
		// tentative (unusable) for a second on every bridge recreation.
		if o, err := runIP("-6", "addr", "replace", addr, "dev", l2iso.BridgeIface, "nodad"); err != nil {
			log.Printf("[host-agent] WARN guest IPv6: add %s to %s: %v: %s", addr, l2iso.BridgeIface, err, bytes.TrimSpace(o))
			return
		}
		log.Printf("[host-agent] guest IPv6: gateway %s on %s", addr, l2iso.BridgeIface)
	case !want && has:
		if o, err := runIP("-6", "addr", "del", addr, "dev", l2iso.BridgeIface); err != nil {
			log.Printf("[host-agent] WARN guest IPv6: remove %s from %s: %v: %s", addr, l2iso.BridgeIface, err, bytes.TrimSpace(o))
		}
	}
}

// egressRefusesIP6 reports whether a sandbox's egress policy denies it IPv6:
// every policy that restricts anything does (egress.go), an open one does not.
// A policy that does not parse is treated as restrictive.
func egressRefusesIP6(w *egresspolicy.Wire) bool {
	if w == nil {
		return false
	}
	pol, err := egresspolicy.Parse(*w)
	return err != nil || !pol.Unrestricted()
}

// guestIP6For returns the IPv6 address and gateway a guest at ip4 is given, or
// ok=false when it gets none: guest IPv6 is off on this host, or the sandbox
// has a restrictive egress policy (every policy rule, and the secrets proxy,
// is IPv4, so such a sandbox gets no IPv6 at all).
func guestIP6For(ip4 string, hasEgressPolicy bool) (addr, gw string, ok bool) {
	if hasEgressPolicy || !guestIP6Snapshot().On {
		return "", "", false
	}
	v6, ok := l2iso.GuestIP6(ip4)
	if !ok {
		return "", "", false
	}
	return fmt.Sprintf("%s/%d", v6, l2iso.GuestPrefixLen6), l2iso.GatewayIP6, true
}

// guestIP6Cmdline is appended to a cold boot's network tokens. The in-VM agent
// applies it (bootNetconf); a template whose agent predates it ignores both
// tokens, exactly as it ignores any unknown one. The names must not start
// with "pt_ip=": recovery reads the IPv4 address back by that prefix.
func guestIP6Cmdline(ip4 string, hasEgressPolicy bool) string {
	addr, gw, ok := guestIP6For(ip4, hasEgressPolicy)
	if !ok {
		return ""
	}
	return fmt.Sprintf(" pt_ip6=%s pt_gw6=%s", addr, gw)
}

// withGuestIP6 adds the IPv6 half to a reconfigure_net request. A clone
// restores holding its template's address, so it is always told: either its
// own address, or to drop the one it has. An in-VM agent that predates this
// ignores both fields (and its MAC restamp has already flushed the address).
func withGuestIP6(req map[string]any, ip4 string, hasEgressPolicy bool) map[string]any {
	if addr, gw, ok := guestIP6For(ip4, hasEgressPolicy); ok {
		req["ip6"] = addr
		req["gateway6"] = gw
	} else {
		req["clear_ip6"] = true
	}
	return req
}
