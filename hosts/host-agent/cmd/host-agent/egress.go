package main

// Per-sandbox egress firewall via nftables.
//
// Each sandbox gets its own nft chain (named after its TAP) hooked into the
// inet platinum_filter forward chain. Rules apply to traffic LEAVING the
// sandbox (iifname == tap). Cross-tenant isolation is already enforced by the
// bridge↔bridge drop in 03-network.sh; this adds per-sandbox outbound CIDR
// allow/deny — same coverage as CubeVS's eBPF egress firewall, but in nft.
//
//   mode="allow", cidrs=["10.0.0.0/8"]   deny those cidrs, allow everything else
//   mode="deny",  cidrs=["0.0.0.0/0"]    deny everything (kill all egress)
//   mode="deny",  cidrs=["1.1.1.1/32"]   only allow 1.1.1.1, deny everything else

import (
	"fmt"
	"log"
	"os/exec"
	"strings"
)

// applyEgressPolicy programs nftables to enforce a per-sandbox egress policy.
//
// We use a dedicated chain per sandbox (named after its TAP), hooked into the
// inet platinum_filter forward chain. Rules apply to traffic coming OUT of the
// sandbox (iifname == tap). This is the same threat-model coverage as CubeVS's
// eBPF egress firewall — cross-tenant isolation is already enforced by the
// bridge↔bridge drop in 03-network.sh; this adds per-sandbox outbound CIDR
// allow/deny.
//
//	mode="allow", cidrs=["10.0.0.0/8"]      → deny those cidrs, allow everything else
//	mode="deny",  cidrs=["0.0.0.0/0"]       → deny everything (kill all egress)
//	mode="deny",  cidrs=["1.1.1.1/32"]      → only allow 1.1.1.1, deny everything else
func applyEgressPolicy(sandboxID, mode string, cidrs []string) error {
	vmsMu.Lock()
	v, ok := vms[sandboxID]
	vmsMu.Unlock()
	if !ok {
		return fmt.Errorf("sandbox %s not running on this host", sandboxID)
	}
	if mode != "allow" && mode != "deny" {
		return fmt.Errorf("mode must be allow|deny")
	}
	chain := egressChainName(v.tapName)
	// 1. Ensure chain exists, then flush its rules. `delete chain` (the
	// previous approach) FAILS SILENTLY when the chain still has a jump
	// rule pointing at it from forward — and we don't drop the jump until
	// step 5 below. Result: old rules stayed, new rules appended, both
	// policies in effect, first-match-wins → policy changes silently
	// degraded to "first one wins". `add chain` is idempotent in nft; `flush
	// chain` empties it. Two-step is correct + race-free.
	exec.Command("nft", "add", "chain", "inet", "platinum_filter", chain).Run()
	if out, err := exec.Command("nft", "flush", "chain", "inet", "platinum_filter", chain).CombinedOutput(); err != nil {
		return fmt.Errorf("flush chain: %w: %s", err, out)
	}
	// 2. Cross-tenant isolation — ALWAYS the first rule in the per-sandbox chain.
	// Drop anything destined to the sandbox /16 (i.e. another sandbox) BEFORE the
	// tenant's per-CIDR rules can green-light it. nft `accept` is terminal, so a
	// tenant policy like {mode:"allow",cidrs:[]} or {mode:"deny",cidrs:["10.42.0.0/16"]}
	// would otherwise short-circuit the bridge↔bridge drop in 03-network.sh and
	// reach a neighbor. This rule makes that impossible regardless of policy.
	// The gateway (10.42.0.1) is host-local → INPUT hook, never this FORWARD
	// chain, so it needs no carve-out here. (This governs the routed IPv4 path;
	// spoofed-source and L2 paths still rely on the base 03-network.sh drop.)
	if out, err := exec.Command("nft", "add", "rule", "inet", "platinum_filter", chain,
		"ip", "daddr", bridgeSubnet, "drop").CombinedOutput(); err != nil {
		return fmt.Errorf("isolation drop: %w: %s", err, out)
	}
	// 3. Per-CIDR rules (external egress only — neighbor traffic already dropped).
	for _, cidr := range cidrs {
		var verdict string
		if mode == "allow" {
			verdict = "drop"
		} else {
			verdict = "accept"
		}
		args := []string{"add", "rule", "inet", "platinum_filter", chain, "ip", "daddr", cidr, verdict}
		if out, err := exec.Command("nft", args...).CombinedOutput(); err != nil {
			return fmt.Errorf("rule %s %s: %w: %s", cidr, verdict, err, out)
		}
	}
	// 4. Default verdict for traffic that didn't match any CIDR.
	def := "accept"
	if mode == "deny" {
		def = "drop"
	}
	if out, err := exec.Command("nft", "add", "rule", "inet", "platinum_filter", chain, def).CombinedOutput(); err != nil {
		return fmt.Errorf("default %s: %w: %s", def, err, out)
	}
	// 5. Hook chain into forward — INSERTED at the top so it runs BEFORE the
	// generic "iifname pt-br0 oifname ext accept" rule (which would otherwise
	// short-circuit the per-sandbox check). Cleanup first: remove any existing
	// jump rules for this sandbox (handle-based delete since nft has no
	// predicate-delete).
	//
	// Match by `ip saddr v.ip` rather than `iifname v.tapName`. When a packet
	// from the sandbox is routed out the bridge, the IP-layer forward chain
	// sees iif=pt-br0 (the bridge), NOT the TAP — even with br_netfilter
	// loaded, you need physiifname to recover the TAP name. Verified live
	// with counter rules: iifname=pt-clo-X matched 0 packets while
	// iifname=pt-br0 carried all traffic. IP-saddr match is bridge-mode
	// independent and matches the per-VM IP that allocIP() owns.
	//
	// Anti-spoof note: a malicious guest could craft packets with a fake src
	// IP and bypass its own egress policy. The bridge doesn't filter — to
	// harden, add an ebtables/bridge rule that drops packets from a TAP whose
	// src IP doesn't match its allocated address. Tracked separately; for
	// non-malicious tenants the current match is sufficient.
	cleanExistingJumps(v.tapName, v.ip)
	if out, err := exec.Command("nft", "insert", "rule", "inet", "platinum_filter", "forward",
		"ip", "saddr", v.ip, "jump", chain).CombinedOutput(); err != nil {
		return fmt.Errorf("hook chain: %w: %s", err, out)
	}
	log.Printf("[host-agent] egress policy applied: sbx=%s tap=%s mode=%s cidrs=%v", sandboxID, v.tapName, mode, cidrs)
	return nil
}

// removeEgressJumps deletes any rule in the forward chain that jumps to the
// given per-sandbox egress chain. MUST run before `delete chain` at teardown:
// nft refuses to delete a chain that still has a jump referencing it, so the
// delete fails silently and BOTH the jump rule AND the chain leak. Because
// allocIP() recycles IPs, a new sandbox that later gets the freed IP would
// inherit the dead sandbox's `ip saddr <ip> jump egress_<tap>` rule — silent
// connectivity loss or a wrong egress policy. Matching by the jump's TARGET
// chain (not by ip/tap) needs only the tap name, so every teardownTAP caller
// is covered. The trailing space after the chain name avoids matching a
// longer chain that shares this one's prefix (egress_x vs egress_x10).
func removeEgressJumps(chain string) {
	out, err := exec.Command("nft", "-a", "list", "chain", "inet", "platinum_filter", "forward").Output()
	if err != nil {
		return
	}
	for _, line := range strings.Split(string(out), "\n") {
		if !strings.Contains(line, "jump "+chain+" ") {
			continue
		}
		hi := strings.Index(line, "# handle ")
		if hi < 0 {
			continue
		}
		handle := strings.TrimSpace(line[hi+len("# handle "):])
		exec.Command("nft", "delete", "rule", "inet", "platinum_filter", "forward", "handle", handle).Run()
	}
}

// egressChainName returns a stable nft chain name derived from a TAP name. nft
// chain names must be ≤ 32 chars and match [A-Za-z0-9_]+.
func egressChainName(tapName string) string {
	s := strings.ReplaceAll(tapName, "-", "_")
	if len(s) > 32 {
		s = s[:32]
	}
	return "egress_" + s
}

// cleanExistingJumps removes any rules in the forward chain that match
// either `iifname <tap> jump …` (legacy match — present on hosts upgraded
// from before the IP-saddr fix) OR `ip saddr <ip> … jump …` (the current
// match). Used before inserting a fresh jump so we don't accumulate
// duplicates across re-applies of the policy.
func cleanExistingJumps(tapName, ip string) {
	out, err := exec.Command("nft", "-a", "list", "chain", "inet", "platinum_filter", "forward").Output()
	if err != nil {
		return
	}
	for _, line := range strings.Split(string(out), "\n") {
		legacy := strings.Contains(line, "iifname \""+tapName+"\" jump ")
		current := ip != "" && strings.Contains(line, "ip saddr "+ip+" jump ")
		if !legacy && !current {
			continue
		}
		hi := strings.Index(line, "# handle ")
		if hi < 0 {
			continue
		}
		handle := strings.TrimSpace(line[hi+len("# handle "):])
		exec.Command("nft", "delete", "rule", "inet", "platinum_filter", "forward", "handle", handle).Run()
	}
}
