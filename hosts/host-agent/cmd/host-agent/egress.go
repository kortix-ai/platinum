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
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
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
// Blocks by default (reject: ICMP port unreachable, so a guest SDK probing
// metadata fails fast). PT_EGRESS_GUARD_MODE=drop discards instead, =counter
// only counts; PT_EGRESS_GUARD=off is the kill switch.
// ---------------------------------------------------------------------------

const guardChain = netguard.ChainName

var (
	egressGuardMu   sync.Mutex
	guardLastSpec   string
	guardOffLogged  bool
	guardBadModeLog bool
	// guardProvenAt is when ensureEgressGuard last read the guard back intact
	// (or installed it). Zero until the first success; reset by any failure.
	guardProvenAt time.Time
)

// guardFreshFor is how long a read-back stays good enough for the per-sandbox
// path. Every policy'd create and resume used to re-prove the guard with three
// nft execs (~11 ms on prod, 2026-10-30: 30% of creates and 64% of resumes
// carry a policy), and a burst of them proved the same chain again and again.
// The 60s ticker still proves it on every tick.
const guardFreshFor = 10 * time.Second

// guardMode reads the enforcement mode from the environment.
func guardMode() string {
	raw := os.Getenv("PT_EGRESS_GUARD_MODE")
	mode, ok := netguard.NormalizeMode(raw)
	if !ok && !guardBadModeLog {
		guardBadModeLog = true
		log.Printf("[host-agent] WARN PT_EGRESS_GUARD_MODE=%q not understood, using reject", raw)
	}
	return mode
}

// guestSMTPBlocked reports whether the guard refuses guest connections to
// :25 (netguard.SMTPPort). On by default; PT_GUEST_SMTP=allow on a host is the
// operator's opt-out, for a host whose tenants are vetted to run a mail relay.
func guestSMTPBlocked() bool {
	return !strings.EqualFold(strings.TrimSpace(os.Getenv("PT_GUEST_SMTP")), "allow")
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

	// Unproven until this call reads the guard back or installs it: every
	// error return below leaves the per-sandbox path re-checking.
	guardProvenAt = time.Time{}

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
	want, skipped := netguard.Rules(mode, bridgeSubnet, netguard.ParseCIDRList(os.Getenv("PT_EGRESS_BLOCK_CIDRS")), guestSMTPBlocked())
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
		guardProvenAt = time.Now()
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
	guardProvenAt = time.Now()
	return nil
}

// ensureEgressGuardFresh is ensureEgressGuard for the per-sandbox path: a guard
// proven within guardFreshFor is taken as still there. Only an operator's
// `nft flush` removes it, and the 60s ticker re-proves it regardless.
func ensureEgressGuardFresh() error {
	egressGuardMu.Lock()
	fresh := !guardProvenAt.IsZero() && time.Since(guardProvenAt) < guardFreshFor
	egressGuardMu.Unlock()
	if fresh {
		return nil
	}
	return ensureEgressGuard()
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

// ─────────── how a create-time policy reaches the TAP that needs it ─────────
//
// AS AN ARGUMENT. Every function that hands a guest a fresh TAP — startVM,
// loadAndResume, restoreVM, restoreClone — takes the sandbox's policy as a
// trailing `egress *egresspolicy.Wire` parameter, nil meaning "the control plane
// sent none", and applies it to the interface before the guest can reach the
// network. The command handler passes the field it just unmarshalled straight
// down. There is no intermediate storage.
//
// THIS WAS A MAP, KEYED BY SANDBOX ID, AND THAT WAS A FAIL-OPEN. The handler
// stored the policy, the TAP-creating function read it, and a `defer` deleted it
// when the command finished. The dispatcher runs one goroutine per command and
// dedupes by command ID alone, so two fresh-TAP commands for the SAME sandbox
// overlap freely — a reconciler-enqueued sandbox.start racing a sandbox.restore
// is the ordinary case — and whichever finished first deleted the entry the
// other was still going to read. The loser booted its guest with NO nft chain,
// silently, with the control plane still reporting the policy.
//
// Making the delete compare-and-swap on a generation counter narrows that and
// does not close it: A stages gen1, B stages gen2, B fails early and deletes
// gen2 — its own, so the CAS matches — and A's read now misses entirely. Any
// scheme where the writer and the reader are separated by shared mutable state
// has this shape, because the lifetime of the value is being inferred rather
// than stated. A parameter states it: the value lives exactly as long as the
// call, and nothing else can reach it.
//
// The parameter also gives the NON-CONSUMING read for free, which the map had to
// be careful about: sandbox.create retries the whole VM bring-up up to four
// times, each attempt with a freshly created TAP, and a policy consumed by the
// first attempt would leave the rest unprotected. A pointer argument re-read on
// every attempt cannot be consumed.
//
// applyEgressPolicyToTap is the real implementation. It takes the interface and
// address explicitly so it can run BEFORE the vms[] entry exists — which is
// what lets a create-time policy be in force from the guest's first packet.
func applyEgressPolicyToTap(sandboxID, tapName, vmIP string, w egresspolicy.Wire) error {
	return applyEgressPolicyToTapGated(sandboxID, tapName, vmIP, w, true)
}

// egressSpoofGate reports whether a forged source address from tap is dropped
// (anti-spoof armed, enforce mode, tap not exempt). A var for tests.
var egressSpoofGate = antispoofCovers

// errSpoofable is the refusal of a restrictive policy on a TAP anti-spoof does
// not cover. The per-sandbox chain is hooked by `ip saddr`, so on such a TAP a
// guest that forges a neighbour's (or an unallocated) source address leaves
// through a chain that is not its own: the policy would read as enforced and
// be bypassable. A refused start or apply is the honest answer.
var errSpoofable = errors.New("refusing a restrictive network policy: source-address anti-spoof is not enforcing for this sandbox's interface on this host (PT_L2_ISOLATION=audit, or the anti-spoof sets could not be applied)")

// applyEgressPolicyToTapGated is applyEgressPolicyToTap. gate=false is only for
// restart rehydration, which re-applies a policy the kernel already enforces
// before anti-spoof has been reconciled (boot step 1.51 runs before 1.52):
// refusing there would remove nothing from the kernel and only keep the proxy
// registry empty.
func applyEgressPolicyToTapGated(sandboxID, tapName, vmIP string, w egresspolicy.Wire, gate bool) error {
	// Best-effort: makes it structurally impossible for a per-sandbox chain to
	// exist without the always-on guard. Never fail the policy apply over it.
	if err := ensureEgressGuardFresh(); err != nil {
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
	if gate && !pol.Unrestricted() && !egressSpoofGate(tapName) {
		return errSpoofable
	}
	// The host resolver, for a default-deny policy, before the redirect that
	// sends its DNS there (egressdns.go).
	if pol.DefaultDeny() {
		if err := startEgressDNS(); err != nil {
			return err
		}
		if err := ensureDNSInput(); err != nil {
			return err
		}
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
	if err := applyEgressChain(chain, tapName, vmIP, pol); err != nil {
		return err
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
	caReady := ca != nil && caPreparedForBoot(sandboxID, ca)
	if pol.Proxy {
		// A CA-backed entry is published pending unless durable proof says the
		// exact authority already reached this guest. The lease loop can observe
		// the registry immediately, so setting this after publication creates an
		// arm-before-trust race.
		proxyRegister(vmIP, tapName, sandboxID, pol, ca, caReady)
	} else {
		proxyUnregister(vmIP)
	}
	if pol.DefaultDeny() {
		dnsRegister(vmIP, tapName, sandboxID, pol)
	} else {
		dnsUnregister(vmIP)
	}
	if err := setRedirectRules(vmIP, pol); err != nil {
		// Roll the registry back so it never claims a policy the datapath is not
		// enforcing.
		if pol.Proxy {
			proxyUnregister(vmIP)
		}
		dnsUnregister(vmIP)
		return err
	}

	// 7. Guest trust store. Cold create prepares the public CA in the cloned
	// rootfs before CH starts, so this path must not make the guaranteed-to-fail
	// five-second vsock call that used to dominate secret-enabled boot time.
	// Live policy changes still install through the already-ready guest agent;
	// resume/recovery marks the work pending until readiness is proven.
	if ca != nil {
		if caReady {
			// Already present before the image entrypoint started.
			wakeSecretLeaseReconcile()
		} else if !sandboxBootReady(sandboxID) {
		} else {
			// syncGuestCA owns the pending→ready transition and leaves the
			// entry fail-closed on any install failure.
			syncGuestCA(sandboxID)
		}
	} else if hadCA(sandboxID) {
		// The policy no longer needs an authority. Withdraw the one the guest was
		// asked to trust rather than leave a live MITM capability with no purpose.
		forgetSandboxCA(sandboxID)
		go removeCAFromGuest(sandboxID)
	}

	log.Printf("[host-agent] egress policy applied: sbx=%s tap=%s allow=%d deny=%d domains=%d rules=%d proxy=%v webOnly=%v",
		sandboxID, tapName, len(pol.Allow), len(pol.Deny), len(pol.Domains), len(pol.Rules), pol.Proxy, pol.WebOnly)
	return nil
}

// clearEgressPolicyFromTap applies the control plane's explicit `egress: null`
// recovery verdict. An empty Wire is not a policy (Parse correctly rejects it),
// so routing null through applyEgressPolicyToTap leaves ordinary recovered VMs
// permanently "unhydrated" and makes the secrets loop ask about them forever.
//
// Remove the jump before the chain, and the redirect before the proxy registry:
// those orderings avoid a dangling nft reference and a brief connection window
// where traffic is redirected to a proxy that no longer knows the sandbox.
func clearEgressPolicyFromTap(sandboxID, tapName, vmIP string) error {
	chain := egressChainName(tapName)
	cleanExistingJumps(tapName, vmIP)
	removeEgressJumps(chain)

	// A never-policy sandbox has no chain. Treat that as the desired state;
	// only fail when a chain exists but cannot be removed.
	if err := exec.Command("nft", "list", "chain", "inet", "platinum_filter", chain).Run(); err == nil {
		if out, err := exec.Command("nft", "flush", "chain", "inet", "platinum_filter", chain).CombinedOutput(); err != nil {
			return fmt.Errorf("clear egress chain: %w: %s", err, bytes.TrimSpace(out))
		}
		if out, err := exec.Command("nft", "delete", "chain", "inet", "platinum_filter", chain).CombinedOutput(); err != nil {
			return fmt.Errorf("delete egress chain: %w: %s", err, bytes.TrimSpace(out))
		}
	}

	removeRedirectRules(vmIP)
	proxyUnregister(vmIP)
	dnsUnregister(vmIP)
	if hadCA(sandboxID) {
		forgetSandboxCA(sandboxID)
		go removeCAFromGuest(sandboxID)
	}
	return nil
}

func sandboxBootReady(sandboxID string) bool {
	vmsMu.Lock()
	defer vmsMu.Unlock()
	v := vms[sandboxID]
	return v != nil && v.bootReady
}

// netPolicyVersion is the network-policy wire version this agent enforces.
// Advertised in the register/heartbeat metadata so the control plane can refuse
// to place a v2 policy on a host that would silently ignore it. Bump only when
// the ENFORCEMENT contract changes, never for an internal refactor.
//
//	2  domain rules and request transforms (the egress proxy).
//	3  guest-to-host INPUT is default-drop (chain inet platinum_filter
//	   pt_guest_in, guestinput.go): a sandbox reaches only the host ports on
//	   its allowlist. The control plane's placement bar is still >= 2; 3 tells
//	   the fleet view which hosts fence guests off from their own services.
//	4  a default-deny sandbox's DNS is answered by the host resolver, which
//	   resolves only allow-listed names (egressdns.go); refusals and drops
//	   are recorded per sandbox (egressblocked.go, op sandbox.egress_blocked);
//	   a restrictive policy is refused on a TAP anti-spoof does not cover.
//	5  webOnly (egresspolicy.Wire.WebOnly): a managed-proxy browser's sandbox
//	   sends nothing past its egress chain but DNS to its resolvers; its
//	   :80/:443 still go through the proxy and the upstream. The control plane
//	   does not gate placement on it: an older agent ignores the field and
//	   keeps that sandbox's other ports and DNS open, as before it existed.
const netPolicyVersion = 5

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
	rules := append(pol.RedirectRules(vmIP, proxyPort), pol.DNSRedirectRules(vmIP, dnsPort)...)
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

// hostInputChain lists the host's `inet platinum_filter input` chain. filtered
// is false only when nft says the chain (or its table) does not exist: a host
// installed by host-install.sh, which builds forward and guard but no input
// chain. Such a host filters no inbound traffic, so there is no drop for a
// port to be opened past, and inserting into the missing chain would fail and
// refuse every spawn that needs the port (ensure-direct-tcp-firewall.sh makes
// the same call). Any other error reports filtered, so the caller still tries
// the insert and surfaces what went wrong.
func hostInputChain() (listing string, filtered bool) {
	out, err := runNft("list", "chain", "inet", "platinum_filter", "input")
	if err == nil {
		return string(out), true
	}
	if bytes.Contains(out, []byte("No such file or directory")) {
		return "", false
	}
	return "", true
}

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
	listing, filtered := hostInputChain()
	if !filtered {
		return nil
	}
	for _, line := range strings.Split(listing, "\n") {
		if strings.Contains(line, "dport "+strconv.Itoa(proxyPort)) && strings.Contains(line, "accept") {
			return nil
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
	if o, e := runNft(args...); e != nil {
		return fmt.Errorf("proxy input rule: %w: %s", e, bytes.TrimSpace(o))
	}
	if !proxyInputLogged {
		proxyInputLogged = true
		log.Printf("[host-agent] egress proxy input rule installed (%s:%d from %s)", bridgeName, proxyPort, bridgeSubnet)
	}
	return nil
}

// ensureDNSInput opens the host resolver's port, UDP and TCP, to sandboxes on
// the host's INPUT chain, for the same reason and with the same scoping as
// ensureProxyInput.
func ensureDNSInput() error {
	listing, filtered := hostInputChain()
	if !filtered {
		return nil
	}
	for _, line := range strings.Split(listing, "\n") {
		if strings.Contains(line, "dport "+strconv.Itoa(dnsPort)) && strings.Contains(line, "accept") {
			return nil
		}
	}
	args := []string{
		"insert", "rule", "inet", "platinum_filter", "input",
		"iifname", bridgeName,
		"ip", "saddr", bridgeSubnet,
		"meta", "l4proto", "{ tcp, udp }",
		"th", "dport", strconv.Itoa(dnsPort),
		"ct", "state", "new", "accept",
	}
	if o, e := runNft(args...); e != nil {
		return fmt.Errorf("dns input rule: %w: %s", e, bytes.TrimSpace(o))
	}
	return nil
}

// reconcileProxyInput re-asserts the input rules from the 60s guard tick, but
// only on hosts that actually have a sandbox using the proxy or the host
// resolver. A host whose sandboxes never restrict egress keeps its ruleset
// untouched.
func reconcileProxyInput() {
	proxyReg.RLock()
	inUse := len(proxyReg.byIP) > 0
	proxyReg.RUnlock()
	dnsReg.RLock()
	dnsInUse := len(dnsReg.byIP) > 0
	dnsReg.RUnlock()
	if inUse {
		if err := ensureProxyInput(); err != nil {
			log.Printf("[host-agent] WARN egress proxy input rule: %v", err)
		}
	}
	if dnsInUse {
		if err := ensureDNSInput(); err != nil {
			log.Printf("[host-agent] WARN egress dns input rule: %v", err)
		}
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
	pending := e != nil && e.caPending && !e.caSyncing && e.ca != nil
	ready := e == nil || !e.caPending
	var ca *sandboxCA
	if pending {
		ca = e.ca
		e.caSyncing = true
	}
	proxyReg.Unlock()
	if !pending {
		// Wake only when no authority remains pending. A second callback while
		// another goroutine is installing must not invite the lease loop to
		// observe half-finished trust.
		if ready {
			wakeSecretLeaseReconcile()
		}
		return
	}
	err := installCAInGuest(sandboxID, ca)
	proxyReg.Lock()
	current := proxyReg.byIP[v.ip]
	if current != nil && current.ca == ca {
		current.caSyncing = false
		if err == nil {
			current.caPending = false
		}
	}
	proxyReg.Unlock()
	if err != nil {
		log.Printf("[host-agent] WARN egress CA install failed for %s: %v", sandboxID, err)
		return
	}
	wakeSecretLeaseReconcile()
}

// markGuestCAReady completes the registry half after a caller installed trust
// concurrently with other mandatory readiness work (warm restore). The exact
// CA pointer check prevents an older install from clearing pending after a
// rotation/re-apply published a different authority.
func markGuestCAReady(sandboxID string, ca *sandboxCA) {
	vmsMu.Lock()
	v, ok := vms[sandboxID]
	vmsMu.Unlock()
	if !ok || ca == nil {
		return
	}
	proxyReg.Lock()
	current := proxyReg.byIP[v.ip]
	if current != nil && current.sandboxID == sandboxID && current.ca == ca {
		current.caPending = false
		current.caSyncing = false
	}
	proxyReg.Unlock()
	wakeSecretLeaseReconcile()
}

// releaseEgressProxyStateByTap drops everything the proxy holds for one
// sandbox, given only the interface name teardownTAP has.
//
// A no-op for the overwhelming majority of sandboxes, which never armed the
// proxy. For the ones that did, skipping it would be worse than a leak — see
// removeRedirectRules for the recycled-IP hazard.
func releaseEgressProxyStateByTap(tapName string) {
	dnsUnregisterTap(tapName)
	ip, sandboxID := proxyIPForTap(tapName)
	if ip == "" {
		return
	}
	removeRedirectRules(ip)
	proxyUnregister(ip)
	if sandboxID != "" {
		releaseSandboxCAHandle(sandboxID)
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
// match) OR `ip6 saddr <the ip's derived IPv6> jump …`. Used before inserting
// a fresh jump so we don't accumulate duplicates across re-applies of the
// policy.
func cleanExistingJumps(tapName, ip string) {
	out, err := exec.Command("nft", "-a", "list", "chain", "inet", "platinum_filter", "forward").Output()
	if err != nil {
		return
	}
	v6, has6 := l2iso.GuestIP6(ip)
	for _, line := range strings.Split(string(out), "\n") {
		legacy := strings.Contains(line, "iifname \""+tapName+"\" jump ")
		current := ip != "" && strings.Contains(line, "ip saddr "+ip+" jump ")
		current6 := has6 && strings.Contains(line, "ip6 saddr "+v6+" jump ")
		if !legacy && !current && !current6 {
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

// applyEgressChain writes steps 1-5 of applyEgressPolicyToTap (the per-TAP
// chain, its rules, the forward jumps) as ONE nft transaction. Each `nft`
// command used to commit its own: prod .124 2026-10-30, ~16 ms a commit, six
// commits for even an open policy, and the resume path's network_setup p50 was
// 85 ms for those sandboxes against 40 ms without a policy. The script runs the
// same statements in the same order, and atomically: no packet ever sees the
// chain flushed but not yet refilled. If nft refuses the script, the statements
// run one by one as before, so a parser difference costs speed, never the
// policy.
func applyEgressChain(chain, tapName, vmIP string, pol *egresspolicy.Policy) error {
	script := egressChainScript(chain, vmIP, pol, egressJumpHandles(tapName, vmIP))
	cmd := exec.Command("nft", "-f", "-")
	cmd.Stdin = strings.NewReader(script)
	out, err := cmd.CombinedOutput()
	if err == nil {
		return nil
	}
	log.Printf("[host-agent] egress chain %s in one transaction failed (%v: %s); applying step by step", chain, err, bytes.TrimSpace(out))
	serr := applyEgressChainStepwise(chain, tapName, vmIP, pol)
	if serr != nil && !pol.Unrestricted() {
		// The step-by-step path flushes first and adds rules one at a time, so
		// a failure part way leaves a chain without its deny drops and its
		// terminal verdict. On a live re-apply the sandbox's jump still points
		// at it, and every packet would fall through it to the forward chain's
		// accept: open egress under a restrictive policy. Close it instead.
		failClosedChain(chain)
	}
	return serr
}

// failClosedChain leaves a sandbox chain dropping everything, after a
// restrictive policy could not be installed into it. Best effort: if nft
// refuses this too, the error the caller returns is all that is left.
func failClosedChain(chain string) {
	script := fmt.Sprintf("flush chain inet platinum_filter %s\nadd rule inet platinum_filter %s drop\n", chain, chain)
	cmd := exec.Command("nft", "-f", "-")
	cmd.Stdin = strings.NewReader(script)
	if out, err := cmd.CombinedOutput(); err != nil {
		log.Printf("[host-agent] ERROR egress chain %s: could not fail closed: %v: %s", chain, err, bytes.TrimSpace(out))
		return
	}
	log.Printf("[host-agent] egress chain %s: policy install failed, chain now drops everything", chain)
}

// egressChainScript renders steps 1-5 as an nft script. A statement's words are
// joined with spaces, which is how nft itself joins its argv.
func egressChainScript(chain, vmIP string, pol *egresspolicy.Policy, staleJumps []string) string {
	var b strings.Builder
	line := func(words ...string) { b.WriteString(strings.Join(words, " ")); b.WriteByte('\n') }
	line("add", "chain", "inet", "platinum_filter", chain)
	line("flush", "chain", "inet", "platinum_filter", chain)
	logPrefix := dropLogPrefix(chain)
	if !pol.Unrestricted() {
		if logPrefix != "" {
			line(append([]string{"add", "rule", "inet", "platinum_filter", chain, "meta", "nfproto", "ipv6"}, egresspolicy.DropLogRule(logPrefix)...)...)
		}
		line("add", "rule", "inet", "platinum_filter", chain,
			"meta", "nfproto", "ipv6", "counter", "reject", "with", "icmpv6", "type", "admin-prohibited")
	}
	for _, r := range pol.FilterRulesLogged(logPrefix) {
		line(append([]string{"add", "rule", "inet", "platinum_filter", chain}, r...)...)
	}
	for _, h := range staleJumps {
		line("delete", "rule", "inet", "platinum_filter", "forward", "handle", h)
	}
	line("insert", "rule", "inet", "platinum_filter", "forward", "ip", "saddr", vmIP, "jump", chain)
	if v6, ok := l2iso.GuestIP6(vmIP); ok {
		line("insert", "rule", "inet", "platinum_filter", "forward", "ip6", "saddr", v6, "jump", chain)
	}
	return b.String()
}

// egressJumpHandles returns the handles of the forward-chain jumps
// cleanExistingJumps removes (same matches), without removing them.
func egressJumpHandles(tapName, ip string) []string {
	out, err := exec.Command("nft", "-a", "list", "chain", "inet", "platinum_filter", "forward").Output()
	if err != nil {
		return nil
	}
	v6, has6 := l2iso.GuestIP6(ip)
	var handles []string
	for _, line := range strings.Split(string(out), "\n") {
		legacy := strings.Contains(line, "iifname \""+tapName+"\" jump ")
		current := ip != "" && strings.Contains(line, "ip saddr "+ip+" jump ")
		current6 := has6 && strings.Contains(line, "ip6 saddr "+v6+" jump ")
		if !legacy && !current && !current6 {
			continue
		}
		hi := strings.Index(line, "# handle ")
		if hi < 0 {
			continue
		}
		handles = append(handles, strings.TrimSpace(line[hi+len("# handle "):]))
	}
	return handles
}

// applyEgressChainStepwise is steps 1-5 one nft command at a time: the path
// before applyEgressChain, kept as its fallback.
func applyEgressChainStepwise(chain, tapName, vmIP string, pol *egresspolicy.Policy) error {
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
	// No IPv6 for a sandbox whose policy restricts anything, first and
	// unconditionally: every rule below is IPv4, and so is the proxy redirect,
	// so forwarding its IPv6 at all would route around the policy. Refused
	// rather than dropped, so an application's IPv6 attempt fails at once and
	// it falls back to IPv4. The guest is normally given no IPv6 address in the
	// first place (guestIP6For); this covers a policy applied to a sandbox that
	// has one. An open policy (what clearing one sends) restricts nothing, so
	// IPv6 stays.
	if !pol.Unrestricted() {
		if out, err := exec.Command("nft", "add", "rule", "inet", "platinum_filter", chain,
			"meta", "nfproto", "ipv6", "counter", "reject", "with", "icmpv6", "type", "admin-prohibited").CombinedOutput(); err != nil {
			return fmt.Errorf("ipv6 refusal: %w: %s", err, out)
		}
	}
	for _, r := range pol.FilterRulesLogged(dropLogPrefix(chain)) {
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
	// The same chain for the sandbox's IPv6 address, which is derived from the
	// IPv4 one (l2iso.GuestIP6), so the refusal above sees its IPv6 too.
	// removeEgressJumps finds this jump by its target chain like the IPv4 one.
	if v6, ok := l2iso.GuestIP6(vmIP); ok {
		if out, err := exec.Command("nft", "insert", "rule", "inet", "platinum_filter", "forward",
			"ip6", "saddr", v6, "jump", chain).CombinedOutput(); err != nil {
			return fmt.Errorf("hook chain (ipv6): %w: %s", err, out)
		}
	}
	return nil
}

// ───────────────────── restart rehydration (design v2, part 3) ─────────────
//
// THE BUG THIS CLOSES. `proxyReg` is in-memory and `proxyLn` is lazy, but the
// nft rules are KERNEL state and survive an agent restart untouched.
// recoverRunningVMs repopulates vms[], the IP reservations and the death
// watchers — and never re-applies the egress policy. The control plane only
// replays a policy inside start/resume/migrate, i.e. on a fresh TAP, and a
// restart creates no TAP. So after `systemctl restart platinum-host-agent`
// every proxied sandbox still has its :80/:443 redirected into the proxy port,
// where either nothing is listening (the listener is lazy and no policy has
// asked for it yet) or the listener refuses the connection because no policy is
// registered for that source address. The traffic blackholes SILENTLY: the CP
// still reports the policy, the sandbox is still `running`, and the guest sees
// connections that hang or reset with nothing in any log to explain it.
//
// THE HONEST TRADEOFF. This makes the control plane a hard dependency for host
// boot recovery, which it was not before: previously a host could come back
// with the CP unreachable and every recovered VM would keep working (wrongly,
// as above, but working). Now a sandbox whose policy cannot be fetched stays
// UNHYDRATED and fails closed on anything that needs a credential. That is the
// right trade — a proxied sandbox was already broken in the old world, it just
// did not say so — but it IS a trade, so: the request is batched, it runs off
// the hot path, a failure never blocks the poll loop, and a background retry
// keeps going until every sandbox is hydrated.

// egressPolicyBatchMax bounds one canonical-policy request. Larger than the
// lease batch because the payload is small and this runs once per boot.
const egressPolicyBatchMax = 256

// canonicalPolicyItem is one entry of the control plane's answer.
//
// `egress: null` with the id PRESENT means "this sandbox has no policy", and is
// an instruction to clear whatever the kernel still holds for it — a policy
// removed while the agent was down otherwise stays enforced forever. An id
// simply ABSENT from the answer means the CP did not speak for it, and nothing
// is touched: an incomplete answer must never be read as "no policy anywhere".
type canonicalPolicyItem struct {
	SandboxID string             `json:"sandboxId"`
	Egress    *egresspolicy.Wire `json:"egress"`
}

type canonicalPolicyResponse struct {
	Policies []canonicalPolicyItem `json:"policies"`
}

// recoverEgressPolicies is boot step 1.51.
//
// ORDERING — every one of these is load-bearing:
//   - AFTER recoverRunningVMs (1.5). It needs vms[] for each sandbox's TAP name
//     and address, and there is no other source for either.
//   - BEFORE pollLoop (1.9). The poll loop starts executing commands against
//     these same sandboxes; a stop/start/exec that lands before the policy is
//     back runs against a half-configured datapath.
//   - ensureAntispoof (1.52) must itself stay after recovery (see l2iso.go), so
//     this sits between the two rather than before either.
//
// The apply is idempotent by construction: applyEgressPolicyToTap adds the
// chain and then FLUSHES it, so re-applying a policy a sandbox already has is a
// no-op with no window in which the chain is hooked but empty.
func recoverEgressPolicies() {
	// Guest IPv6 waits for this (guestip6.go): until a recovered sandbox's
	// policy is re-applied, its chain may lack the IPv6 refusal.
	defer egressRecovered.Store(true)
	targets := recoveredTapTargets()
	if len(targets) == 0 {
		log.Printf("[host-agent] egress rehydrate: no recovered VMs")
		return
	}
	ids := make([]string, 0, len(targets))
	for id := range targets {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	// Fail closed from here until each one is proven re-applied.
	markHydrationPending(ids)
	rehydrateEgressFor(ids, targets)
	if len(pendingHydrationIDs()) > 0 {
		startEgressRehydrateRetry()
	}
}

// egressRehydrateRetrying is set while a retryEgressRehydration loop runs, so a
// late adoption joins the running loop (it re-reads the pending set each pass)
// instead of starting a second one.
var egressRehydrateRetrying atomic.Bool

func startEgressRehydrateRetry() {
	if !egressRehydrateRetrying.CompareAndSwap(false, true) {
		return
	}
	go func() {
		defer guard("egressRehydrateRetry")
		for {
			retryEgressRehydration()
			egressRehydrateRetrying.Store(false)
			// An id marked pending as the loop decided to exit would otherwise
			// wait for the next adoption to be retried.
			if len(pendingHydrationIDs()) == 0 || !egressRehydrateRetrying.CompareAndSwap(false, true) {
				return
			}
		}
	}()
}

// markAdoptedUnhydrated is called BEFORE a VM recovered after boot (a held VM
// adopted by the retry loop, or one rebuilt from disk on demand) enters vms[].
// From the moment it is tracked, the lease loop may arm credentials for it; it
// must fail closed until its policy is re-applied and its lease answered, as a
// VM recovered at boot does. Only this VM: every other sandbox is untouched.
func markAdoptedUnhydrated(sandboxID string) { markHydrationPending([]string{sandboxID}) }

// rehydrateAdoptedVM is recoverEgressPolicies for one VM tracked after boot.
// Boot recovery only ever covered what was in vms[] at the time, so a VM held
// for recovery and adopted later kept its kernel redirect into a proxy with no
// registry entry for it: its proxied traffic blackholed, silently, for the
// rest of the agent's life. Off the caller's path; the retry loop takes over
// when the control plane does not answer.
func rehydrateAdoptedVM(sandboxID string) {
	go func() {
		defer guard("egressRehydrateAdopted")
		t, ok := recoveredTapTargets()[sandboxID]
		if !ok {
			// Gone already (a stop that adopted it to tear it down), or tracked
			// without an address: the retry loop resolves either.
			startEgressRehydrateRetry()
			return
		}
		rehydrateEgressFor([]string{sandboxID}, map[string]tapTarget{sandboxID: t})
		if pending, _ := hydrationPending(sandboxID); pending {
			startEgressRehydrateRetry()
		}
	}()
}

// recoveredTapTargets snapshots the interface + address of every VM currently
// in vms[]. Both are required: the chain is named after the TAP and the forward
// hook matches on the source address.
type tapTarget struct{ tap, ip string }

func recoveredTapTargets() map[string]tapTarget {
	vmsMu.Lock()
	defer vmsMu.Unlock()
	out := make(map[string]tapTarget, len(vms))
	for id, v := range vms {
		if v.tapName == "" || v.ip == "" {
			continue
		}
		out[id] = tapTarget{tap: v.tapName, ip: v.ip}
	}
	return out
}

// rehydrateEgressFor asks the control plane for the canonical policy of each id
// and re-applies it. Ids the CP does not answer for stay pending.
func rehydrateEgressFor(ids []string, targets map[string]tapTarget) {
	applied, cleared, failed := 0, 0, 0
	for start := 0; start < len(ids); start += egressPolicyBatchMax {
		end := start + egressPolicyBatchMax
		if end > len(ids) {
			end = len(ids)
		}
		var resp canonicalPolicyResponse
		body := map[string]any{"sandboxIds": ids[start:end]}
		if _, err := cpPostStatus("/internal/hosts/"+hostID+"/egress-policies", body, &resp, 20*time.Second); err != nil {
			log.Printf("[host-agent] egress rehydrate: control plane refused a batch of %d: %v", end-start, err)
			failed += end - start
			continue
		}
		current := recoveredTapTargets()
		for _, it := range resp.Policies {
			t, ok := targets[it.SandboxID]
			if !ok {
				continue // the CP answered for something this host is not running
			}
			// The targets were read before the round trip. A VM stopped since
			// must not get a chain and a proxy entry for an interface and an
			// address that are no longer its own.
			if now, still := current[it.SandboxID]; !still || now != t {
				continue
			}
			var err error
			if it.Egress == nil {
				err = clearEgressPolicyFromTap(it.SandboxID, t.tap, t.ip)
			} else {
				err = applyEgressPolicyToTapGated(it.SandboxID, t.tap, t.ip, *it.Egress, false)
			}
			if err != nil {
				log.Printf("[host-agent] egress rehydrate: %s: %v", it.SandboxID, err)
				failed++
				continue
			}
			// A recovered guest is already running; do not wait for the
			// 30-second liveness heartbeat to rediscover that fact before
			// acknowledging its persisted public CA. Run each guest operation
			// concurrently so a host with many secret sandboxes does not
			// serialize their availability.
			if ent := secretsProxyEntry(it.SandboxID); ent != nil && ent.caPending {
				go syncGuestCA(it.SandboxID)
			}
			if it.Egress == nil {
				cleared++
			} else {
				applied++
			}
			markPolicyHydrated(it.SandboxID)
		}
	}
	log.Printf("[host-agent] egress rehydrate: %d re-applied, %d cleared, %d unresolved of %d VM(s)",
		applied, cleared, failed, len(ids))
}

// retryEgressRehydration keeps trying the ids that are still pending.
//
// Without it, one failed boot-time batch would leave those sandboxes failing
// closed until the next agent restart — the correct SAFETY answer and a
// terrible availability one, and there is no reason to accept both when the
// retry costs fifteen lines. It re-reads the pending set each pass, so a
// sandbox that was hydrated by the first attempt is never re-marked.
func retryEgressRehydration() {
	d := 5 * time.Second
	for {
		time.Sleep(d)
		pending := pendingHydrationIDs()
		if len(pending) == 0 {
			return
		}
		targets := recoveredTapTargets()
		live := pending[:0]
		for _, id := range pending {
			if _, ok := targets[id]; ok {
				live = append(live, id)
			} else {
				// The VM went away while we were retrying. Nothing to hydrate;
				// drop it so it stops holding the retry loop open.
				markPolicyHydrated(id)
				markLeaseHydrated(id)
			}
		}
		if len(live) > 0 {
			rehydrateEgressFor(live, targets)
		}
		if len(pendingHydrationIDs()) == 0 {
			log.Printf("[host-agent] egress rehydrate: every recovered VM is hydrated")
			return
		}
		if d < 2*time.Minute {
			d *= 2
		}
	}
}
