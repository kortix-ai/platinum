package main

// Per-sandbox egress firewall via nftables.
//
// Each sandbox gets its own nft chain (named after its TAP) hooked into the
// inet platinum_filter forward chain. Rules apply to traffic LEAVING the
// sandbox (iifname == tap). Cross-tenant isolation is NOT this file's job and
// is not the 03-network.sh drop either: it is enforced by table bridge
// pt_l2_v1 (the switched path, which no ip-layer rule ever sees) plus chain
// inet platinum_filter pt_xtenant (the routed-via-gateway path), both installed
// and re-verified by the host-agent. See l2iso.go. What this file adds is
// per-sandbox outbound CIDR allow/deny.
//
//   mode="allow", cidrs=["10.0.0.0/8"]   deny those cidrs, allow everything else
//   mode="deny",  cidrs=["0.0.0.0/0"]    deny everything (kill all egress)
//   mode="deny",  cidrs=["1.1.1.1/32"]   only allow 1.1.1.1, deny everything else

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/netguard"
)

// ---------------------------------------------------------------------------
// Always-on metadata / link-local guard.
//
// The per-sandbox chains below are opt-in AND match on `ip saddr`, so a guest
// that spoofs its source address evades its own policy (see the anti-spoof note
// at the bottom of applyEgressPolicy). The guard chain closes that: it is a
// SECOND base chain on the forward hook at priority -10, so it is evaluated
// before the priority-0 forward chain no matter what order the per-sandbox
// jumps were inserted in, and every rule matches on DESTINATION only, which a
// guest cannot spoof.
//
// Host-originated traffic traverses the OUTPUT hook, never FORWARD, so an
// unqualified forward-hook drop cannot break the host's own metadata access.
// The rules are deliberately not qualified by iifname either: at the IP forward
// hook the iif is the bridge (pt-br0), never the TAP.
//
// Ships in counter-only mode by default. PT_EGRESS_GUARD_MODE=drop enforces;
// PT_EGRESS_GUARD=off is the kill switch.
// ---------------------------------------------------------------------------

const guardChain = netguard.ChainName

var (
	egressGuardMu   sync.Mutex
	guardLastSpec   string
	guardOffLogged  bool
	guardBadModeLog bool
)

// guardMode reads the enforcement mode from the environment.
func guardMode() string {
	raw := os.Getenv("PT_EGRESS_GUARD_MODE")
	mode, ok := netguard.NormalizeMode(raw)
	if !ok && !guardBadModeLog {
		guardBadModeLog = true
		log.Printf("[host-agent] WARN PT_EGRESS_GUARD_MODE=%q not understood, using counter", raw)
	}
	return mode
}

// guardListRules returns the guard chain's current rules, normalised so they
// compare equal to what netguard.Rules builds.
func guardListRules() ([]string, error) {
	out, err := exec.Command("nft", "list", "chain", "inet", "platinum_filter", guardChain).Output()
	if err != nil {
		return nil, err
	}
	var rules []string
	for _, line := range strings.Split(string(out), "\n") {
		l := strings.TrimSpace(line)
		if l == "" || l == "}" || strings.HasPrefix(l, "table ") ||
			strings.HasPrefix(l, "chain ") || strings.HasPrefix(l, "type ") {
			continue
		}
		rules = append(rules, netguard.NormalizeRule(l))
	}
	return rules, nil
}

// guardChainSpecOK reports whether the guard chain exists and, if so, whether
// its base-chain spec is the one we want. `nft add chain` does NOT update an
// existing chain that has a different hook/priority, so without this check any
// future priority change would silently never land on an upgraded host.
func guardChainSpecOK() (exists bool, specOK bool) {
	out, err := exec.Command("nft", "-j", "list", "chain", "inet", "platinum_filter", guardChain).Output()
	if err != nil {
		return false, false
	}
	var doc struct {
		Nftables []struct {
			Chain *struct {
				Type string `json:"type"`
				Hook string `json:"hook"`
				Prio *int   `json:"prio"`
			} `json:"chain"`
		} `json:"nftables"`
	}
	if json.Unmarshal(out, &doc) != nil {
		return false, false
	}
	for _, e := range doc.Nftables {
		if e.Chain == nil {
			continue
		}
		if e.Chain.Prio == nil {
			// Regular (non-base) chain squatting on the name.
			return true, false
		}
		return true, e.Chain.Type == "filter" && e.Chain.Hook == "forward" && *e.Chain.Prio == netguard.Priority
	}
	return false, false
}

// ensureEgressGuard installs (and self-heals) the guard chain. Idempotent and
// safe to call from both the 60s ticker and the CP command path.
func ensureEgressGuard() error {
	egressGuardMu.Lock()
	defer egressGuardMu.Unlock()

	// Kill switch, read on EVERY call so host.env plus a restart is a 30-second
	// mitigation. Without it, backing out a bad rule would need a fleet-wide
	// binary rollback, because the 60s loop re-applies it.
	if strings.EqualFold(strings.TrimSpace(os.Getenv("PT_EGRESS_GUARD")), "off") {
		if !guardOffLogged {
			guardOffLogged = true
			log.Printf("[host-agent] egress guard DISABLED (PT_EGRESS_GUARD=off)")
		}
		return nil
	}

	// The table is created by 01-bootstrap.sh's /etc/nftables.conf, not by us.
	// After an operator's `nft flush ruleset` it is gone and every `add chain`
	// would fail forever, so re-create it first. Idempotent.
	exec.Command("nft", "add", "table", "inet", "platinum_filter").Run()

	exists, specOK := guardChainSpecOK()
	if exists && !specOK {
		if out, err := exec.Command("nft", "delete", "chain", "inet", "platinum_filter", guardChain).CombinedOutput(); err != nil {
			return fmt.Errorf("delete stale guard chain: %w: %s", err, bytes.TrimSpace(out))
		}
		exists = false
	}
	if !exists {
		spec := fmt.Sprintf("{ type filter hook forward priority %d ; policy accept ; }", netguard.Priority)
		if out, err := exec.Command("nft", "add", "chain", "inet", "platinum_filter", guardChain, spec).CombinedOutput(); err != nil {
			return fmt.Errorf("add guard chain: %w: %s", err, bytes.TrimSpace(out))
		}
	}

	mode := guardMode()
	want, skipped := netguard.Rules(mode, bridgeSubnet, netguard.ParseCIDRList(os.Getenv("PT_EGRESS_BLOCK_CIDRS")))
	for _, s := range skipped {
		// Skip, never abort: one bad operator entry must not take the whole
		// guard down.
		log.Printf("[host-agent] WARN egress guard: ignoring invalid PT_EGRESS_BLOCK_CIDRS entry %q", s)
	}
	wantNorm := netguard.NormalizeRules(want)

	// LIST-COMPARE-REPAIR, not flush-rebuild: an unconditional flush every 60s
	// means a real window, every minute, forever, on every host, where the
	// guard is absent.
	if have, err := guardListRules(); err == nil && equalStrings(have, wantNorm) {
		return nil
	}

	if out, err := exec.Command("nft", "flush", "chain", "inet", "platinum_filter", guardChain).CombinedOutput(); err != nil {
		return fmt.Errorf("flush guard chain: %w: %s", err, bytes.TrimSpace(out))
	}
	for _, r := range want {
		args := append([]string{"add", "rule", "inet", "platinum_filter", guardChain}, r...)
		if out, err := exec.Command("nft", args...).CombinedOutput(); err != nil {
			return fmt.Errorf("guard rule %v: %w: %s", r, err, bytes.TrimSpace(out))
		}
	}
	spec := mode + "|" + strings.Join(wantNorm, "|")
	if spec != guardLastSpec {
		guardLastSpec = spec
		log.Printf("[host-agent] egress guard installed: mode=%s rules=%d", mode, len(want))
	}
	return nil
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

// applyEgressPolicy programs nftables to enforce a per-sandbox egress policy.
//
// We use a dedicated chain per sandbox (named after its TAP), hooked into the
// inet platinum_filter forward chain. Rules apply to traffic coming OUT of the
// sandbox (iifname == tap). Cross-tenant isolation is enforced elsewhere (table
// bridge pt_l2_v1 and chain pt_xtenant, both host-agent owned, see l2iso.go);
// this adds per-sandbox outbound CIDR allow/deny.
//
// The wire payload is re-validated here, not trusted: internal/egresspolicy
// owns both the parse and the rule compilation, so the ONLY strings that reach
// nft argv are ones that survived a charset it controls. See that package for
// why emission order is the policy.
//
// Two enforcement paths, chosen by the policy itself:
//   - Pure CIDR (every sandbox today) → nft alone. Nothing is added to the
//     datapath.
//   - Domain filtering or a transform → the same nft chain PLUS a redirect of
//     :80/:443 into the egress proxy, which is the only component that can see
//     a hostname.
func applyEgressPolicy(sandboxID string, w egresspolicy.Wire) error {
	vmsMu.Lock()
	v, ok := vms[sandboxID]
	vmsMu.Unlock()
	if !ok {
		return fmt.Errorf("sandbox %s not running on this host", sandboxID)
	}
	return applyEgressPolicyToTap(sandboxID, v.tapName, v.ip, w)
}

// pendingEgress holds a create-time policy between the command handler reading
// it off the wire and startVM applying it to the freshly-created TAP.
//
// The same shape as pendingEnvVars, and for the same reason: startVM's
// signature is already long, and a create that never reaches startVM must not
// leave the value behind.
var (
	pendingEgressMu sync.Mutex
	pendingEgress   = map[string]egresspolicy.Wire{}
)

func setPendingEgress(sandboxID string, w egresspolicy.Wire) {
	pendingEgressMu.Lock()
	pendingEgress[sandboxID] = w
	pendingEgressMu.Unlock()
}

// takePendingEgress reads the create-time policy WITHOUT consuming it: the
// cold-boot path retries the whole VM bring-up up to four times, each with a
// fresh TAP, and a policy consumed by the first attempt would leave every later
// attempt unprotected. clearPendingEgress runs once the command completes.
func takePendingEgress(sandboxID string) (egresspolicy.Wire, bool) {
	pendingEgressMu.Lock()
	defer pendingEgressMu.Unlock()
	w, ok := pendingEgress[sandboxID]
	return w, ok
}

func clearPendingEgress(sandboxID string) {
	pendingEgressMu.Lock()
	delete(pendingEgress, sandboxID)
	pendingEgressMu.Unlock()
}

// applyEgressPolicyToTap is the real implementation. It takes the interface and
// address explicitly so it can run BEFORE the vms[] entry exists — which is
// what lets a create-time policy be in force from the guest's first packet.
func applyEgressPolicyToTap(sandboxID, tapName, vmIP string, w egresspolicy.Wire) error {
	// Best-effort: makes it structurally impossible for a per-sandbox chain to
	// exist without the always-on guard. Never fail the policy apply over it.
	if err := ensureEgressGuard(); err != nil {
		log.Printf("[host-agent] WARN egress guard: %v", err)
	}
	jailDir := filepath.Join(dataRoot, "vms", sandboxID)
	pol, err := egresspolicy.Parse(w)
	if err != nil {
		// Reject BEFORE touching nft. A policy that is half-understood must
		// never be half-installed: the flush below would already have dropped
		// the previous, possibly restrictive, rules.
		return fmt.Errorf("invalid egress policy: %w", err)
	}
	// Arm the proxy before the redirect rule exists, so no packet is ever sent
	// to a port with nothing listening on it.
	if pol.Proxy {
		if err := startEgressProxy(); err != nil {
			return err
		}
		if err := ensureProxyInput(); err != nil {
			return err
		}
	}
	chain := egressChainName(tapName)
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
	// 2-4. The compiled rules, in order. Rule 1 is ALWAYS the cross-tenant drop:
	// anything destined to the sandbox /16 (i.e. another sandbox) is dropped
	// BEFORE the tenant's own rules can green-light it. nft `accept` is
	// terminal, so a policy that allows a broad superset (0.0.0.0/0, 10.0.0.0/8)
	// would otherwise green-light a neighbour from inside this chain. The
	// gateway (10.42.0.1) is host-local → INPUT hook, never this FORWARD chain,
	// so it needs no carve-out here.
	//
	// DEFENCE IN DEPTH ONLY. The authoritative cross-tenant drops are the
	// host-agent's: table bridge pt_l2_v1 for the switched path (which this
	// chain, and every other ip-layer rule, never sees) and chain pt_xtenant at
	// forward priority -20 for the routed path, ahead of every jump inserted
	// here.
	for _, r := range pol.FilterRules() {
		args := append([]string{"add", "rule", "inet", "platinum_filter", chain}, r...)
		if out, err := exec.Command("nft", args...).CombinedOutput(); err != nil {
			return fmt.Errorf("rule %v: %w: %s", r, err, out)
		}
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
	// Anti-spoof note: this match is only as trustworthy as the source address.
	// That is what the tap_ip / tap_mac sets in table bridge pt_l2_v1 are for —
	// they drop, at the bridge's prerouting hook, any frame whose source does
	// not match the address its TAP was allocated (see l2iso.go).
	//
	// Those rules are NOT always live. They are disarmed while any pt-* bridge
	// port has no binding (a VM recovery could not reach), and they are
	// counter-only under PT_L2_ISOLATION=audit. Both states are logged loudly
	// every cycle. While disarmed, a malicious guest can still forge a source
	// address and dodge its own egress policy; the cross-tenant drops are
	// unaffected either way.
	cleanExistingJumps(tapName, vmIP)
	if out, err := exec.Command("nft", "insert", "rule", "inet", "platinum_filter", "forward",
		"ip", "saddr", vmIP, "jump", chain).CombinedOutput(); err != nil {
		return fmt.Errorf("hook chain: %w: %s", err, out)
	}

	// 6. Proxy arming. The registry entry MUST exist before the redirect rule
	// does: a connection reaching the proxy with no policy on file is refused
	// (fail closed), so installing them the other way round would drop traffic
	// for the width of the race.
	var ca *sandboxCA
	if pol.NeedsCA() {
		if ca, err = loadOrCreateSandboxCA(sandboxID, jailDir); err != nil {
			return fmt.Errorf("egress CA: %w", err)
		}
	}
	if pol.Proxy {
		proxyRegister(vmIP, tapName, sandboxID, pol, ca)
	} else {
		proxyUnregister(vmIP)
	}
	if err := setRedirectRules(vmIP, pol); err != nil {
		// Roll the registry back so it never claims a policy the datapath is not
		// enforcing.
		if pol.Proxy {
			proxyUnregister(vmIP)
		}
		return err
	}

	// 7. Guest trust store. Only for a policy carrying a transform — the single
	// case where a header cannot be injected without terminating TLS. A guest
	// that is not up yet (create-time apply) is not an error: the pending flag
	// makes the create path finish the job once the in-VM agent answers.
	if ca != nil {
		if err := installCAInGuest(sandboxID, ca); err != nil {
			log.Printf("[host-agent] egress CA install deferred for %s: %v", sandboxID, err)
			markCAPending(vmIP)
		}
	} else if hadCA(sandboxID) {
		// The policy no longer needs an authority. Withdraw the one the guest was
		// asked to trust rather than leave a live MITM capability with no purpose.
		forgetSandboxCA(sandboxID)
		go removeCAFromGuest(sandboxID)
	}

	log.Printf("[host-agent] egress policy applied: sbx=%s tap=%s allow=%d deny=%d domains=%d rules=%d proxy=%v",
		sandboxID, tapName, len(pol.Allow), len(pol.Deny), len(pol.Domains), len(pol.Rules), pol.Proxy)
	return nil
}

// netPolicyVersion is the network-policy wire version this agent enforces.
// Advertised in the register/heartbeat metadata so the control plane can refuse
// to place a v2 policy on a host that would silently ignore it. Bump only when
// the ENFORCEMENT contract changes, never for an internal refactor.
const netPolicyVersion = 2

// egressNatTable is a table of our own rather than a chain in platinum_nat:
// 03-network.sh deletes and recreates that table wholesale on every run, which
// would take every live sandbox's redirect with it.
const egressNatTable = "platinum_egress"

// ensureEgressNat creates the redirect table/chain. Idempotent; re-creates
// itself after an operator's `nft flush ruleset`.
func ensureEgressNat() error {
	exec.Command("nft", "add", "table", "ip", egressNatTable).Run()
	// dstnat priority (-100), the standard hook point for a redirect.
	if out, err := exec.Command("nft", "add", "chain", "ip", egressNatTable, "prerouting",
		"{ type nat hook prerouting priority dstnat ; policy accept ; }").CombinedOutput(); err != nil {
		return fmt.Errorf("egress nat chain: %w: %s", err, bytes.TrimSpace(out))
	}
	return nil
}

// setRedirectRules makes the sandbox's redirect rules match its policy exactly:
// installed when the policy needs the proxy, absent when it does not.
func setRedirectRules(vmIP string, pol *egresspolicy.Policy) error {
	rules := pol.RedirectRules(vmIP, proxyPort)
	if len(rules) == 0 {
		removeRedirectRules(vmIP)
		return nil
	}
	if err := ensureEgressNat(); err != nil {
		return err
	}
	// Replace, don't append: a re-apply must not leave the previous generation's
	// rule behind, and prerouting is first-match-wins.
	removeRedirectRules(vmIP)
	for _, r := range rules {
		args := append([]string{"add", "rule", "ip", egressNatTable, "prerouting"}, r...)
		if out, err := exec.Command("nft", args...).CombinedOutput(); err != nil {
			return fmt.Errorf("redirect rule %v: %w: %s", r, err, bytes.TrimSpace(out))
		}
	}
	return nil
}

// removeRedirectRules drops every prerouting rule for one sandbox IP.
//
// Called at teardown as well as on re-apply. Missing it would be worse than a
// leak: allocIP() recycles addresses, so a later sandbox handed the freed IP
// would inherit a redirect into a proxy that holds no policy for it — and the
// proxy fails closed, which presents as "the network is broken" with no clue
// why.
func removeRedirectRules(vmIP string) {
	out, err := exec.Command("nft", "-a", "list", "chain", "ip", egressNatTable, "prerouting").Output()
	if err != nil {
		return // table absent — nothing to clean
	}
	needle := "ip saddr " + vmIP + " "
	for _, line := range strings.Split(string(out), "\n") {
		if !strings.Contains(line, needle) {
			continue
		}
		hi := strings.Index(line, "# handle ")
		if hi < 0 {
			continue
		}
		handle := strings.TrimSpace(line[hi+len("# handle "):])
		exec.Command("nft", "delete", "rule", "ip", egressNatTable, "prerouting", "handle", handle).Run()
	}
}

var proxyInputLogged bool

// ensureProxyInput opens the proxy port to sandboxes on the host's INPUT chain.
//
// The base ruleset (01-bootstrap.sh) ends its input chain with `ct state new
// drop`, so without this rule the host itself drops every redirected connection
// and egress simply stops for any sandbox using domain filtering. Installed at
// runtime rather than in the bootstrap file so it also lands on
// already-provisioned hosts, and re-checked on every apply plus the 60s guard
// tick so it self-heals after an operator's `nft flush ruleset`.
//
// Scoped to the bridge interface AND the sandbox subnet. Together with the
// listener binding to the bridge address rather than 0.0.0.0, the port is
// unreachable from off-host for two independent reasons.
//
// Deliberately NOT a sync.Once: a Once consumed by a failure would never retry,
// leaving the port shut for the life of the process.
func ensureProxyInput() error {
	// Cheap idempotence check. The port number appears in no other input rule,
	// so its presence alongside an accept is a sufficient marker.
	if out, err := exec.Command("nft", "list", "chain", "inet", "platinum_filter", "input").Output(); err == nil {
		for _, line := range strings.Split(string(out), "\n") {
			if strings.Contains(line, "dport "+strconv.Itoa(proxyPort)) && strings.Contains(line, "accept") {
				return nil
			}
		}
	}
	// insert, not add: it has to precede the chain's terminal `ct state new drop`.
	args := []string{
		"insert", "rule", "inet", "platinum_filter", "input",
		"iifname", bridgeName,
		"ip", "saddr", bridgeSubnet,
		"tcp", "dport", strconv.Itoa(proxyPort),
		"ct", "state", "new", "accept",
	}
	if o, e := exec.Command("nft", args...).CombinedOutput(); e != nil {
		return fmt.Errorf("proxy input rule: %w: %s", e, bytes.TrimSpace(o))
	}
	if !proxyInputLogged {
		proxyInputLogged = true
		log.Printf("[host-agent] egress proxy input rule installed (%s:%d from %s)", bridgeName, proxyPort, bridgeSubnet)
	}
	return nil
}

// reconcileProxyInput re-asserts the input rule from the 60s guard tick, but
// only on hosts that actually have a sandbox using the proxy. A host whose
// sandboxes never use domain filtering keeps its ruleset untouched.
func reconcileProxyInput() {
	proxyReg.RLock()
	inUse := len(proxyReg.byIP) > 0
	proxyReg.RUnlock()
	if !inUse {
		return
	}
	if err := ensureProxyInput(); err != nil {
		log.Printf("[host-agent] WARN egress proxy input rule: %v", err)
	}
}

// markCAPending records that the guest was not reachable when the authority was
// installed, so the create path retries once the in-VM agent answers.
func markCAPending(vmIP string) {
	proxyReg.Lock()
	defer proxyReg.Unlock()
	if e := proxyReg.byIP[vmIP]; e != nil {
		e.caPending = true
	}
}

func hadCA(sandboxID string) bool {
	caMu.Lock()
	defer caMu.Unlock()
	_, ok := caCache[sandboxID]
	return ok
}

// syncGuestCA finishes a deferred trust-store install. Called once the in-VM
// agent answers, so a create-time policy is fully in force before the sandbox
// is ever reported running.
func syncGuestCA(sandboxID string) {
	vmsMu.Lock()
	v, ok := vms[sandboxID]
	vmsMu.Unlock()
	if !ok {
		return
	}
	proxyReg.Lock()
	e := proxyReg.byIP[v.ip]
	pending := e != nil && e.caPending && e.ca != nil
	var ca *sandboxCA
	if pending {
		ca = e.ca
		e.caPending = false
	}
	proxyReg.Unlock()
	if !pending {
		return
	}
	if err := installCAInGuest(sandboxID, ca); err != nil {
		log.Printf("[host-agent] WARN egress CA install failed for %s: %v", sandboxID, err)
		markCAPending(v.ip)
	}
}

// releaseEgressProxyStateByTap drops everything the proxy holds for one
// sandbox, given only the interface name teardownTAP has.
//
// A no-op for the overwhelming majority of sandboxes, which never armed the
// proxy. For the ones that did, skipping it would be worse than a leak — see
// removeRedirectRules for the recycled-IP hazard.
func releaseEgressProxyStateByTap(tapName string) {
	ip, sandboxID := proxyIPForTap(tapName)
	if ip == "" {
		return
	}
	removeRedirectRules(ip)
	proxyUnregister(ip)
	if sandboxID != "" {
		forgetSandboxCA(sandboxID)
	}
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
