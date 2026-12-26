package main

// Cross-tenant isolation on the sandbox bridge (Linux-only glue).
//
// The rule text, the JSON verification and the set reconciliation all live in
// internal/l2iso so they can be unit-tested natively. This file only shells out
// to nft and wires the two phases into the agent's lifecycle:
//
//	PHASE A  ensureL2Isolation, from verifyRuntimeCapabilities (startup + the
//	         30s capability ticker). Installs the bridge table, both cross-tenant
//	         DROPS, the sets, the counters and an EMPTY anti-spoof chain. This is
//	         schedulability-gating and fail-closed. It is safe to gate on because
//	         the two drops do not depend on set contents: they can stop
//	         guest-to-guest traffic, they can never blackhole a guest.
//
//	PHASE B  ensureAntispoof, only AFTER recoverRunningVMs, then every 60s. This
//	         is NEVER schedulability-gating. It reconciles the sets against the
//	         running VMs and arms anti-spoof only when every pt-* port on the
//	         bridge is accounted for; otherwise it DISARMS (self-disabling, not
//	         blackholing) and logs the uncovered ports every cycle.
//
// While anti-spoof is disarmed (uncovered TAP, or PT_L2_ISOLATION=audit) the
// per-sandbox egress policy remains bypassable by source spoofing: egress.go
// must keep its `ip saddr` jump because at the IP forward hook the iif is the
// bridge, never the TAP (verified live with counter rules, see egress.go). The
// cross-tenant drops stay up regardless.

import (
	"bytes"
	"fmt"
	"log"
	"net/netip"
	"os"
	"os/exec"
	"sort"
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

// Injection points. Swapped in tests; never reassigned at runtime.
var (
	runNft = func(args ...string) ([]byte, error) {
		return exec.Command("nft", args...).CombinedOutput()
	}
	runNftScript = func(script string) ([]byte, error) {
		cmd := exec.Command("nft", "-f", "-")
		cmd.Stdin = strings.NewReader(script)
		return cmd.CombinedOutput()
	}
	// brifDir is the bridge's port list. Scanning THIS rather than
	// /sys/class/net keeps the capability probe TAP (pt-tapchk, capabilities.go)
	// out of scope: it is never bridged.
	brifDir = "/sys/class/net/" + l2iso.BridgeIface + "/brif"
)

var (
	// A sync.Mutex whose starts can go ahead of queued teardowns
	// (netlocks_create_first.go).
	l2Mu               createFirstMutex
	antispoofInstalled bool
	// antispoofExempt is the exempt set's content as last armed: the bridge
	// ports with no binding. Sorted. Empty in the steady state.
	antispoofExempt []string
	l2ModeBadLogged bool
	l2LastUncovered string
	// managedTaps spans the lifecycle gap between TAP creation and vms map
	// registration. It remains populated until teardown so reconciliation can
	// distinguish an agent-created TAP from an unaccounted bridge port. l2Mu
	// guards every access.
	managedTaps = map[string]struct{}{}
	// peerGroups is the control plane's last delivered answer to "which
	// sandboxes on this host may talk to each other" (infra/celld/PEERING.md).
	// SANDBOX IDS, never TAP names or IPs: the agent resolves those from its own
	// vms map, so a wrong or stale answer here can never name an interface the
	// agent has not itself bound anti-spoof to. l2Mu guards it.
	peerGroups []peerGroupWire
	// peerStats is what the last reconciliation did, reported in the heartbeat
	// as metadata.peering so "why can't cell B reach cell A" is answerable
	// from the control plane instead of a host shell.
	peerStats peerReconcileStats
)

// peerReconcileStats is the heartbeat's view of peer reconciliation.
type peerReconcileStats struct {
	GroupsWanted   int    `json:"groupsWanted"`   // groups the control plane sent
	GroupsResolved int    `json:"groupsResolved"` // groups with >= 2 members this host could bind to a TAP
	MembersSkipped int    `json:"membersSkipped"` // members with no VM / no TAP on this host
	PairsAdded     int    `json:"pairsAdded"`
	PairsDeleted   int    `json:"pairsDeleted"`
	IPsAdded       int    `json:"ipsAdded"`
	IPsDeleted     int    `json:"ipsDeleted"`
	Failures       int    `json:"failures"`
	At             string `json:"at,omitempty"`
	// LastError is the first nft failure of the last reconciliation, verbatim
	// but bounded: on dev every one of 12 element adds failed each beat and
	// nothing outside the host's journal said why (measured 2026-09-05).
	LastError string `json:"lastError,omitempty"`
	// Totals are MONOTONIC since the agent started. Everything above is what the
	// LAST reconciliation did, which on a quiet beat is zeros — so a grant and a
	// withdrawal that both happened between two heartbeats showed as nothing on
	// dev (2026-09-05: pairs granted in ≤10 s, withdrawn in 1 s, heartbeat
	// "pairsAdded 0 pairsDeleted 0"). Totals cannot un-happen.
	Totals *peerTotals `json:"totals,omitempty"`
}

type peerTotals struct {
	Reconciles   int `json:"reconciles"`
	PairsAdded   int `json:"pairsAdded"`
	PairsDeleted int `json:"pairsDeleted"`
	IPsAdded     int `json:"ipsAdded"`
	IPsDeleted   int `json:"ipsDeleted"`
	Failures     int `json:"failures"`
}

var peerTotalsAcc peerTotals

// boundedErr keeps an nft failure short enough for a heartbeat.
func boundedErr(err error, out []byte) string {
	msg := err.Error() + ": " + string(bytes.TrimSpace(out))
	if len(msg) > 240 {
		msg = msg[:240]
	}
	return msg
}

// peerStatsSnapshot is safe to call from the heartbeat goroutine.
func peerStatsSnapshot() peerReconcileStats {
	l2Mu.Lock()
	defer l2Mu.Unlock()
	snap := peerStats
	tot := peerTotalsAcc
	snap.Totals = &tot
	return snap
}

// peerGroupWire is the heartbeat's peerGroups element. ID is opaque (the CP
// sends an org id) and is used only in this agent's logs.
type peerGroupWire struct {
	ID        string   `json:"id"`
	Sandboxes []string `json:"sandboxes"`
}

// l2Mode reads the enforcement mode on every call, so host.env plus a restart
// is the break-glass. There is no "off": audit still drops cross-tenant
// traffic, it only downgrades the anti-spoof rules to counters.
func l2Mode() l2iso.Mode {
	raw := os.Getenv("PT_L2_ISOLATION")
	mode, ok := l2iso.ParseMode(raw)
	if !ok && !l2ModeBadLogged {
		l2ModeBadLogged = true
		log.Printf("[host-agent] WARN PT_L2_ISOLATION=%q not understood, using enforce", raw)
	}
	return mode
}

// listTable reads a table as JSON. A missing table is not an error here: it
// returns an empty document so the caller's verify fails and the apply runs.
func listTable(family, name string) *l2iso.Doc {
	out, err := runNft("-j", "list", "table", family, name)
	if err != nil {
		return &l2iso.Doc{}
	}
	doc, err := l2iso.Parse(out)
	if err != nil {
		log.Printf("[host-agent] l2iso: could not parse `nft -j list table %s %s`: %v", family, name, err)
		return &l2iso.Doc{}
	}
	return doc
}

// ensureL2Isolation installs and verifies BOTH cross-tenant drops. VERIFY
// FIRST: on a healthy host this is two reads and no transaction, which matters
// because it runs every 30s on every host forever.
//
// Returns an error only when a drop cannot be PROVEN present by read-back. It
// never inspects set contents and never installs an anti-spoof rule, so it
// cannot take a running guest off the network.
func ensureL2Isolation() error {
	l2Mu.Lock()
	defer l2Mu.Unlock()

	// --- L2: table bridge pt_l2_v1 ---
	doc := listTable("bridge", l2iso.BridgeTable)
	if l2iso.NeedsRebuild(doc) {
		// A previous agent version left an incompatible shape behind. `add set`
		// and `add chain` ERROR against an existing object with a different
		// spec, so the atomic transaction would fail forever and this
		// fail-closed gate would quarantine the host. Drop and rebuild, and
		// force a re-seed before any anti-spoof rule comes back: the rebuild
		// takes the set elements with it.
		log.Printf("[host-agent] l2iso: table bridge %s has an incompatible schema, rebuilding", l2iso.BridgeTable)
		if out, err := runNft("delete", "table", "bridge", l2iso.BridgeTable); err != nil {
			return fmt.Errorf("delete stale bridge table: %w: %s", err, bytes.TrimSpace(out))
		}
		antispoofInstalled = false
		wakeFloodPin() // anti-spoof is gone with the table: stop dropping by source now
		doc = &l2iso.Doc{}
	}
	if err := l2iso.VerifyL2(doc); err != nil {
		// Modern kernels autoload this; ignore the error and let the read-back
		// be the judge.
		exec.Command("modprobe", "nf_tables_bridge").Run()
		if out, aerr := runNftScript(l2iso.L2Ruleset()); aerr != nil {
			return fmt.Errorf("apply bridge isolation (%v): %w: %s", err, aerr, bytes.TrimSpace(out))
		}
		if verr := l2iso.VerifyL2(listTable("bridge", l2iso.BridgeTable)); verr != nil {
			return fmt.Errorf("bridge isolation not present after apply: %w", verr)
		}
		log.Printf("[host-agent] l2iso: installed table bridge %s (guest-to-guest drop live)", l2iso.BridgeTable)
	}

	// --- L3: chain inet platinum_filter pt_xtenant ---
	fdoc := listTable("inet", l2iso.FilterTable)
	if l2iso.XtenantChainNeedsRebuild(fdoc) {
		log.Printf("[host-agent] l2iso: chain inet %s %s has the wrong spec, recreating", l2iso.FilterTable, l2iso.XtenantChain)
		if out, err := runNft("delete", "chain", "inet", l2iso.FilterTable, l2iso.XtenantChain); err != nil {
			return fmt.Errorf("delete stale %s chain: %w: %s", l2iso.XtenantChain, err, bytes.TrimSpace(out))
		}
		fdoc = &l2iso.Doc{}
	}
	// Guest IPv6 (guestip6.go): decide ON or OFF, and put the masquerade in
	// place BEFORE the gate opens. None of it can fail this gate: anything
	// that goes wrong lands on OFF, which is the state every host had before
	// guest IPv6 existed.
	ip6, why := wantGuestIP6()
	if ip6.On() && !egressPoliciesSettled() && l2iso.VerifyL3(fdoc, ip6) != nil {
		ip6, why = l2iso.IP6Egress{}, "waiting for recovered sandboxes' egress policies to be re-applied"
	}
	if ip6.On() {
		if err := ensureNat6(ip6.Uplink); err != nil {
			log.Printf("[host-agent] WARN guest IPv6: %v", err)
			ip6, why = l2iso.IP6Egress{}, "masquerade could not be installed"
		}
	}
	if err := ensureL3(fdoc, ip6); err != nil {
		if !ip6.On() {
			return err
		}
		// The routed drop is what gates schedulability, not IPv6: fall back
		// to the ruleset every host already runs before failing the host.
		log.Printf("[host-agent] WARN guest IPv6: %v; falling back to OFF", err)
		ip6, why = l2iso.IP6Egress{}, "routed rules could not be installed"
		if err := ensureL3(listTable("inet", l2iso.FilterTable), ip6); err != nil {
			return err
		}
	}
	if !ip6.On() {
		removeNat6()
	}
	ensureBridgeGateway6(!guestIP6Disabled())
	ensureBridgeNeighProbe(l2iso.BridgeIface)
	setGuestIP6Status(guestIP6Status{On: ip6.On(), Uplink: ip6.Uplink, Reason: why})
	ignoreGuestRouterAdverts()
	return nil
}

// ensureL3 verifies pt_xtenant for the guest IPv6 state ip6 and re-applies it
// (one flush-and-add transaction) when it does not match. Caller holds l2Mu.
func ensureL3(fdoc *l2iso.Doc, ip6 l2iso.IP6Egress) error {
	err := l2iso.VerifyL3(fdoc, ip6)
	if err == nil {
		return nil
	}
	if out, aerr := runNftScript(l2iso.L3Ruleset(ip6)); aerr != nil {
		return fmt.Errorf("apply routed isolation (%v): %w: %s", err, aerr, bytes.TrimSpace(out))
	}
	if verr := l2iso.VerifyL3(listTable("inet", l2iso.FilterTable), ip6); verr != nil {
		return fmt.Errorf("routed isolation not present after apply: %w", verr)
	}
	log.Printf("[host-agent] l2iso: installed chain inet %s %s (routed guest-to-guest drop live, guest IPv6 %s)",
		l2iso.FilterTable, l2iso.XtenantChain, map[bool]string{true: "ON via " + ip6.Uplink, false: "OFF"}[ip6.On()])
	return nil
}

// bridgeAcceptRA is the bridge's accept_ra sysctl. Swapped in tests.
var bridgeAcceptRA = "/proc/sys/net/ipv6/conf/" + l2iso.BridgeIface + "/accept_ra"

// ignoreGuestRouterAdverts stops the host learning IPv6 routes and addresses
// from a guest. With accept_ra=1 the kernel honours router advertisements on
// the bridge whenever IPv6 forwarding is off, which is the case on dev hosts
// (measured 2026-10-08), so any guest could push routes into the host. The
// host never needs one there. Best effort: the bridge does not exist until the
// first TAP, and this runs every 30s.
func ignoreGuestRouterAdverts() {
	b, err := os.ReadFile(bridgeAcceptRA)
	if err != nil || strings.TrimSpace(string(b)) == "0" {
		return
	}
	if err := os.WriteFile(bridgeAcceptRA, []byte("0"), 0o644); err != nil {
		log.Printf("[host-agent] WARN l2iso: could not set %s to 0: %v", bridgeAcceptRA, err)
		return
	}
	log.Printf("[host-agent] l2iso: %s set to 0 (router advertisements from guests ignored)", bridgeAcceptRA)
}

// ---------------------------------------------------------------------------
// Per-TAP set elements
// ---------------------------------------------------------------------------

// addTapBindings registers a TAP's allowed source addresses. Best effort: a
// failure here must never fail a spawn, and reconcileL2Sets repairs it within
// 60s. Called BEFORE the TAP joins the bridge so no unprotected frame ever
// reaches the segment.
func addTapBindings(tap string, binds ...l2iso.Binding) {
	adds := tapBindingAdds(tap, binds)
	if len(adds) == 0 {
		return
	}
	addTapBindingAdds(tap, adds)
}

// tapBindingAdds is the set elements a TAP's bindings ask for.
func tapBindingAdds(tap string, binds []l2iso.Binding) []tapBindingAdd {
	if tap == "" {
		return nil
	}
	for i := 0; i < len(tap); i++ {
		c := tap[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.') {
			log.Printf("[host-agent] WARN l2iso: refusing invalid tap name %q", tap)
			return nil
		}
	}
	var adds []tapBindingAdd
	for _, b := range binds {
		if b.IP != "" {
			if err := l2iso.ValidateElem(l2iso.SetTapIP, l2iso.Elem{Tap: "pt-0", Val: b.IP}); err != nil {
				log.Printf("[host-agent] WARN l2iso: refusing invalid tap_ip binding: %v", err)
				continue
			}
			adds = append(adds, tapBindingAdd{l2iso.SetTapIP, b.IP})
		}
		if b.MAC != "" {
			if err := l2iso.ValidateElem(l2iso.SetTapMAC, l2iso.Elem{Tap: "pt-0", Val: b.MAC}); err != nil {
				log.Printf("[host-agent] WARN l2iso: refusing invalid tap_mac binding: %v", err)
				continue
			}
			adds = append(adds, tapBindingAdd{l2iso.SetTapMAC, b.MAC})
		}
		// The IPv6 address is derived, never allocated, so it is bound for every
		// TAP whether or not this guest was given IPv6: an unused binding permits
		// nothing the guest could not already do with its IPv4 one.
		if v6, ok := l2iso.GuestIP6(b.IP); ok {
			if err := l2iso.ValidateElem(l2iso.SetTapIP6, l2iso.Elem{Tap: "pt-0", Val: v6}); err == nil {
				adds = append(adds, tapBindingAdd{l2iso.SetTapIP6, v6})
			}
		}
	}
	return adds
}

// addTapBindingAdds commits one TAP's elements: native, then one nft script,
// then element by element.
func addTapBindingAdds(tap string, adds []tapBindingAdd) {
	if err := tryNativeTapBindings(tap, adds); err == nil {
		return
	}
	// ONE nft transaction, as teardown does (applyNftDeletes). Every create and
	// resume binds three elements here; as three processes that was 16.9 ms,
	// batched 5.8 ms (prod .124, 2026-10-30, p50 of 10). A failing batch commits
	// nothing, so each element is then retried on its own exactly as before.
	lines := make([]string, len(adds))
	for i, a := range adds {
		lines[i] = strings.Join(l2iso.AddElementArgs(a.set, l2iso.Elem{Tap: tap, Val: a.val}), " ")
	}
	if _, err := runNftScript(strings.Join(lines, "\n") + "\n"); err == nil {
		return
	}
	for _, a := range adds {
		if out, err := runNft(l2iso.AddElementArgs(a.set, l2iso.Elem{Tap: tap, Val: a.val})...); err != nil {
			log.Printf("[host-agent] WARN l2iso: bind %s -> %s: %v: %s", tap, a.val, err, bytes.TrimSpace(out))
		}
	}
}

// stageTapBindings declares the TAP before it can appear on the bridge and
// installs its source bindings in the same l2Mu critical section. Without this
// declaration, the periodic reconciler can delete the new elements before the
// bridge join because the VM is not in vms yet. It can then observe the joined
// TAP without an IP binding, disarm anti-spoof, and withdraw secretPolicyV2.
func stageTapBindings(tap string, binds ...l2iso.Binding) {
	if tap == "" {
		return
	}
	if l2BindGroupCommit.Load() {
		stageTapBindingsGrouped(tap, binds) // l2_bind_group.go: the same critical section, shared by a round
		return
	}
	l2Mu.LockStart()
	defer l2Mu.Unlock()
	managedTaps[tap] = struct{}{}
	addTapBindings(tap, binds...)
	// The new TAP's address is pinned now: the flood guard can drop for it
	// without waiting for its next self-heal.
	wakeFloodPin()
}

// removeTapBindings deletes specific temporary bindings (such as a template's
// baked IP/MAC after a warm clone has moved onto its new IP) in one nft batch
// so the baked address cannot bypass newIP's egress/metering rules until the
// next 60 s reconcile tick.
func removeTapBindings(tap string, binds ...l2iso.Binding) {
	if tap == "" || len(binds) == 0 {
		return
	}
	var dels []nftDelete
	for _, b := range binds {
		if b.IP != "" && l2iso.ValidateElem(l2iso.SetTapIP, l2iso.Elem{Tap: tap, Val: b.IP}) == nil {
			dels = append(dels, nftDelete{argv: l2iso.DelElementArgs(l2iso.SetTapIP, l2iso.Elem{Tap: tap, Val: b.IP})})
		}
		if b.MAC != "" && l2iso.ValidateElem(l2iso.SetTapMAC, l2iso.Elem{Tap: tap, Val: b.MAC}) == nil {
			dels = append(dels, nftDelete{argv: l2iso.DelElementArgs(l2iso.SetTapMAC, l2iso.Elem{Tap: tap, Val: b.MAC})})
		}
		if v6, ok := l2iso.GuestIP6(b.IP); ok && l2iso.ValidateElem(l2iso.SetTapIP6, l2iso.Elem{Tap: tap, Val: v6}) == nil {
			dels = append(dels, nftDelete{argv: l2iso.DelElementArgs(l2iso.SetTapIP6, l2iso.Elem{Tap: tap, Val: v6})})
		}
	}
	if len(dels) == 0 {
		return
	}
	l2Mu.LockBehindStarts()
	defer l2Mu.Unlock()
	applyNftDeletes(dels)
}

// releaseTapBindings removes the TAP declaration and nft elements atomically
// with respect to reconciliation. The caller deletes the link first, so no
// bridge port can become uncovered when this function removes the declaration.
func releaseTapBindings(tap string) {
	if tap == "" {
		return
	}
	l2Mu.Lock()
	releaseTapBindingsLocked(tap)
}

// releaseTapBindingsBehindStarts is teardownTAP's call. Its two nft processes
// let a queued start's one-millisecond staging go first
// (netlocks_create_first.go).
func releaseTapBindingsBehindStarts(tap string) {
	if tap == "" {
		return
	}
	l2Mu.LockBehindStarts()
	releaseTapBindingsLocked(tap)
}

// releaseTapBindingsLocked does the release and unlocks l2Mu.
func releaseTapBindingsLocked(tap string) {
	defer l2Mu.Unlock()
	delete(managedTaps, tap)
	// PEER ELEMENTS FIRST, and this order is load-bearing rather than tidy.
	//
	// TAP names and guest IPs are BOTH RECYCLED — pt-tap-<vsockCid>, pt-fork-
	// <octet>, pt-clo-<octet> — so a peer element that outlives its sandbox does
	// not merely go stale, it waits to be inherited by whoever gets that name
	// next, and that guest can belong to any org. The CP-driven reconcile is a
	// 60s backstop; revocation has to be immediate and local, here.
	//
	// It is read BEFORE the TAP's elements go because the ROUTED peer set is
	// keyed by ADDRESS, and the only place this agent can still learn this TAP's
	// address is the tap_ip binding about to be removed. Afterwards there is
	// nothing left to resolve it from and the routed half of the hole survives.
	//
	// One listing feeds both, and every removal goes in ONE nft transaction,
	// peers first. Each element used to be its own nft process and commit,
	// 15-30 ms apiece on a dev host (2026-10-29: three tap elements alone cost
	// 57 ms of a 263 ms stop teardown).
	bdoc := listTable("bridge", l2iso.BridgeTable)
	applyNftDeletes(append(peerElemDeletes(tap, bdoc), tapElemDeletes(tap, bdoc)...))
}

// nftDelete is one element a teardown removes, and the heartbeat total its
// removal counts into (nil: none).
type nftDelete struct {
	argv  []string
	total *int
}

// peerElemDeletes lists every peer element that mentions a TAP, on both
// layers, from bdoc (the bridge table, read before the TAP's binding goes).
//
// They COUNT into the heartbeat totals: this is the path a cell's delete takes
// (the withdrawal lands in ~1 s, long before the next reconcile), and totals
// that only saw reconcile-driven deletes read pairsDeleted 0 forever on dev
// (2026-09-05 09:02Z, measured right after the totals shipped).
func peerElemDeletes(tap string, bdoc *l2iso.Doc) []nftDelete {
	// The TAP's own addresses, read before its binding is dropped.
	ips := map[string]struct{}{}
	for _, e := range bdoc.Elements(l2iso.SetTapIP) {
		if e.Tap == tap {
			ips[e.Val] = struct{}{}
		}
	}
	var dels []nftDelete
	for _, e := range bdoc.PeerElements(l2iso.SetPeerPairs) {
		if e.A == tap || e.B == tap {
			dels = append(dels, nftDelete{argv: l2iso.DelPeerPairArgs(e), total: &peerTotalsAcc.PairsDeleted})
		}
	}
	if len(ips) == 0 {
		return dels
	}
	for _, e := range listTable("inet", l2iso.FilterTable).PeerElements(l2iso.SetPeerIPs) {
		_, a := ips[e.A]
		_, b := ips[e.B]
		if a || b {
			dels = append(dels, nftDelete{argv: l2iso.DelPeerIPArgs(e), total: &peerTotalsAcc.IPsDeleted})
		}
	}
	return dels
}

// tapElemDeletes lists every element belonging to a TAP in all three binding
// sets. Takes only the TAP name because teardownTAP does (network.go), and
// most of its call sites have no IP in scope. Reconcile is the real reaper;
// this just keeps the steady state clean.
func tapElemDeletes(tap string, doc *l2iso.Doc) []nftDelete {
	var dels []nftDelete
	for _, set := range []string{l2iso.SetTapIP, l2iso.SetTapMAC, l2iso.SetTapIP6} {
		for _, e := range doc.Elements(set) {
			if e.Tap == tap {
				dels = append(dels, nftDelete{argv: l2iso.DelElementArgs(set, e)})
			}
		}
	}
	return dels
}

// applyNftDeletes removes the elements in one transaction. They come from a
// listing taken under l2Mu, so it fails only when something outside this agent
// changed the sets meanwhile; then each goes on its own, so the rest still
// do. Caller holds l2Mu. Best effort in the same sense as the rest of this
// file: reconcilePeerSets repairs whatever a failure leaves behind within 60s.
func applyNftDeletes(dels []nftDelete) {
	if len(dels) == 0 {
		return
	}
	lines := make([]string, len(dels))
	for i, d := range dels {
		lines[i] = strings.Join(d.argv, " ")
	}
	if _, err := runNftScript(strings.Join(lines, "\n") + "\n"); err == nil {
		for _, d := range dels {
			if d.total != nil {
				*d.total++
			}
		}
		return
	}
	for _, d := range dels {
		out, err := runNft(d.argv...)
		switch {
		case err != nil && d.total != nil:
			peerTotalsAcc.Failures++
			log.Printf("[host-agent] WARN l2iso: %s: %v: %s", strings.Join(d.argv[2:], " "), err, bytes.TrimSpace(out))
		case err == nil && d.total != nil:
			*d.total++
		}
	}
}

// desiredBindings snapshots the running VMs. This is the truth the sets are
// reconciled against.
func desiredBindings() []l2iso.Binding {
	// VMs held for recovery adoption are alive on the bridge too (see
	// pendingBindings). Read BEFORE vms[] and never nested with it: adoption
	// tracks the VM before it drops it from the pending set, so a VM adopted
	// between the two reads is in vms[] by the second, and one cannot fall
	// through both (an unaccounted port disarms the whole host).
	held := pendingBindings()
	vmsMu.Lock()
	out := make([]l2iso.Binding, 0, len(vms)+len(held))
	for _, v := range vms {
		if v == nil || v.tapName == "" {
			continue
		}
		out = append(out, l2iso.Binding{Tap: v.tapName, IP: v.ip, MAC: v.mac})
	}
	for _, p := range held {
		if _, tracked := vms[p.id]; tracked {
			continue // adopted meanwhile: its entry above is the truth
		}
		out = append(out, l2iso.Binding{Tap: p.tap, IP: p.ip, MAC: p.mac})
	}
	vmsMu.Unlock()
	return out
}

// bridgePorts lists the bridge's enslaved interfaces.
func bridgePorts() ([]string, error) {
	ents, err := os.ReadDir(brifDir)
	if err != nil {
		return nil, err
	}
	ports := make([]string, 0, len(ents))
	for _, e := range ents {
		ports = append(ports, e.Name())
	}
	return ports, nil
}

// withManagedTaps adds agent-created TAPs that are not visible in brif yet.
// reconcileL2Sets calls this while holding l2Mu. Treating these declarations as
// ports preserves their just-installed elements before bridge attachment. A
// declared TAP without an IP element still reports uncovered and disarms.
func withManagedTaps(ports []string) []string {
	seen := make(map[string]struct{}, len(ports)+len(managedTaps))
	out := make([]string, 0, len(ports)+len(managedTaps))
	for _, port := range ports {
		if _, ok := seen[port]; ok {
			continue
		}
		seen[port] = struct{}{}
		out = append(out, port)
	}
	for tap := range managedTaps {
		if _, ok := seen[tap]; ok {
			continue
		}
		seen[tap] = struct{}{}
		out = append(out, tap)
	}
	return out
}

// reconcileL2Sets makes the sets agree with the running VMs and reports whether
// every pt-* bridge port is covered. Coverage false is the guard for the case
// recoverRunningVMs cannot cover: it silently skips a VM whose ch-remote probe
// failed, and that VM is alive, on the bridge, and absent from the vms map.
//
// uncovered lists the ports with no binding when the sets were applied without
// a failure. After a failed element apply it is nil with covered false: the
// plan's coverage cannot be trusted then, and the caller must disarm.
func reconcileL2Sets() (covered bool, uncovered []string, err error) {
	desired := desiredBindings()
	ports, err := bridgePorts()
	if err != nil {
		// An idle host has no bridge until its first TAP is created. With no
		// running VM, this is the same covered state as an empty bridge. Keep
		// all other read failures fail-safe, including a missing bridge while
		// the in-memory VM registry contains a guest.
		if os.IsNotExist(err) && len(desired) == 0 {
			ports = []string{}
		} else {
			return false, nil, fmt.Errorf("read %s: %w", brifDir, err)
		}
	}
	ports = withManagedTaps(ports)
	doc := listTable("bridge", l2iso.BridgeTable)
	plan := l2iso.Reconcile(desired, doc.Elements(l2iso.SetTapIP), doc.Elements(l2iso.SetTapMAC), ports)

	// Coverage is computed from the PLAN, i.e. from what we INTEND to bind. If an
	// element apply fails we therefore cannot claim the TAP is covered: arming
	// anti-spoof over a TAP with no binding blackholes that VM outright (its own
	// frames fail `!= @tap_ip` and are dropped). Track any failure and refuse to
	// report coverage, which routes the caller into the existing disarm branch.
	// Over-disarming is safe by construction: a disarmed chain only forgoes
	// anti-spoof, while the cross-tenant drops stay up.
	applyFailed := false
	apply := func(set string, add, del []l2iso.Elem) {
		// Deletes first: a stale (tap, wrong-ip) pair is the dangerous one.
		for _, e := range del {
			if out, derr := runNft(l2iso.DelElementArgs(set, e)...); derr != nil {
				applyFailed = true
				log.Printf("[host-agent] WARN l2iso: unbind %s %s . %s: %v: %s", set, e.Tap, e.Val, derr, bytes.TrimSpace(out))
			}
		}
		for _, e := range add {
			if out, aerr := runNft(l2iso.AddElementArgs(set, e)...); aerr != nil {
				applyFailed = true
				log.Printf("[host-agent] WARN l2iso: bind %s %s . %s: %v: %s", set, e.Tap, e.Val, aerr, bytes.TrimSpace(out))
			}
		}
	}
	apply(l2iso.SetTapIP, plan.AddIP, plan.DelIP)
	apply(l2iso.SetTapMAC, plan.AddMAC, plan.DelMAC)
	// IPv6 failures are logged but never reported as uncovered: a TAP without
	// its IPv6 binding loses IPv6 only, and disarming would take IPv4
	// anti-spoof away from every guest on the host for it.
	add6, del6 := l2iso.ReconcileIP6(desired, doc.Elements(l2iso.SetTapIP6), ports)
	failedSoFar := applyFailed
	apply(l2iso.SetTapIP6, add6, del6)
	applyFailed = failedSoFar
	if !plan.Empty() || len(add6)+len(del6) > 0 {
		log.Printf("[host-agent] l2iso: sets reconciled (+%d/-%d ip, +%d/-%d mac, +%d/-%d ip6)",
			len(plan.AddIP), len(plan.DelIP), len(plan.AddMAC), len(plan.DelMAC), len(add6), len(del6))
	}
	if applyFailed {
		log.Printf("[host-agent] l2iso: set reconcile had failures — reporting UNCOVERED so anti-spoof disarms " +
			"rather than arming over a TAP with no binding (retried next cycle)")
		return false, nil, nil
	}
	return plan.Covered(), plan.Uncovered, nil
}

// ensureAntispoof is PHASE B. It never gates schedulability and never returns
// an error.
//
// A bridge port with no binding (a VM the agent could not re-adopt) used to
// disarm the whole chain, so EVERY guest on the host could forge a source
// address and dodge its own egress policy. Now only that port is exempt
// (l2iso.SetAntispoofExempt) and every bound TAP stays checked. The whole chain
// is still emptied when the set apply itself failed: then no plan says which
// TAPs hold a binding, and arming over one without would blackhole it.
// antispoofEnforcing (the secrets gate) stays false while any port is exempt:
// an exempt guest can forge a neighbour's address, and the proxy identifies a
// tenant by source address.
func ensureAntispoof() {
	l2Mu.Lock()
	defer l2Mu.Unlock()
	// The flood guard drops only for sources this chain pins: tell it at once
	// when what is pinned may have changed (runs before the unlock above).
	wasArmed, wasExempt := antispoofInstalled, strings.Join(antispoofExempt, ",")
	defer func() {
		if antispoofInstalled != wasArmed || strings.Join(antispoofExempt, ",") != wasExempt {
			wakeFloodPin()
		}
	}()

	covered, uncovered, err := reconcileL2Sets()
	if err != nil {
		log.Printf("[host-agent] WARN l2iso: cannot reconcile anti-spoof sets: %v (anti-spoof left as-is)", err)
		return
	}
	if !covered && len(uncovered) == 0 {
		if l2LastUncovered != "?" {
			l2LastUncovered = "?"
			captureErr(fmt.Errorf("l2iso: anti-spoof disarmed, set apply failed"),
				"l2iso-uncovered", map[string]string{"host": hostID})
		}
		log.Printf("[host-agent] l2iso: anti-spoof DISARMED — the set apply failed, so no TAP is proven bound " +
			"(cross-tenant drops stay up; egress policy is spoofable and restrictive policies are refused until this clears)")
		if out, ferr := runNftScript(l2iso.DisarmAntispoofScript()); ferr != nil {
			log.Printf("[host-agent] WARN l2iso: could not flush anti-spoof chain: %v: %s", ferr, bytes.TrimSpace(out))
		}
		antispoofInstalled = false
		antispoofExempt = nil
		return
	}
	if list := strings.Join(uncovered, ","); list != l2LastUncovered {
		l2LastUncovered = list
		if list != "" {
			captureErr(fmt.Errorf("l2iso: anti-spoof exempts uncovered bridge ports: %s", list),
				"l2iso-uncovered", map[string]string{"host": hostID})
		}
	}
	if len(uncovered) > 0 {
		log.Printf("[host-agent] l2iso: anti-spoof EXEMPTS bridge ports with no binding: %s "+
			"(every bound TAP stays checked; org secrets are withheld until this clears)", strings.Join(uncovered, ","))
	}

	mode := l2Mode()
	doc := listTable("bridge", l2iso.BridgeTable)
	// Verified by content, not by rule count: a count passed a chain an older
	// agent armed without the EtherType allowlist (l2iso.AntispoofRules), so
	// an upgraded host would have kept letting VLAN-tagged frames past.
	if antispoofInstalled && equalStrings(antispoofExempt, uncovered) && l2iso.VerifyAntispoof(doc, mode) == nil {
		return // steady state: no transaction
	}
	if out, err := runNftScript(l2iso.AntispoofScript(mode, uncovered...)); err != nil {
		log.Printf("[host-agent] WARN l2iso: anti-spoof apply failed: %v: %s", err, bytes.TrimSpace(out))
		antispoofInstalled = false
		antispoofExempt = nil
		return
	}
	if err := l2iso.VerifyAntispoof(listTable("bridge", l2iso.BridgeTable), mode); err != nil {
		log.Printf("[host-agent] WARN l2iso: anti-spoof read-back: %v", err)
		antispoofInstalled = false
		antispoofExempt = nil
		return
	}
	antispoofInstalled = true
	antispoofExempt = append([]string(nil), uncovered...)
	log.Printf("[host-agent] l2iso: anti-spoof armed (mode=%s, exempt=%d)", mode, len(uncovered))
}

// antispoofCovers reports whether a forged source address from tap is dropped
// right now: the chain is armed, in enforce mode, and tap is not exempt.
func antispoofCovers(tap string) bool {
	l2Mu.Lock()
	defer l2Mu.Unlock()
	if !antispoofInstalled || tap == "" || l2Mode() != l2iso.ModeEnforce {
		return false
	}
	for _, p := range antispoofExempt {
		if p == tap {
			return false
		}
	}
	return true
}

// antispoofPinnedSources lists the guest IPv4 sources that one TAP, and only
// that TAP, can send from right now, or none and why. The flood guard drops
// only for these (floodguard.go): it keys its buckets by source address, so a
// source another guest could forge must never decide a drop.
//
// A source is pinned when anti-spoof is armed, in enforce mode, with no exempt
// port (an exempt guest can forge ANY address), and exactly one TAP holds it in
// tap_ip with no other TAP holding its derived IPv6 address in tap_ip6.
func antispoofPinnedSources() ([]string, string) {
	l2Mu.Lock()
	defer l2Mu.Unlock()
	switch {
	case l2Mode() != l2iso.ModeEnforce:
		return nil, "PT_L2_ISOLATION is not enforce, so anti-spoof only counts forged sources"
	case !antispoofInstalled:
		return nil, "anti-spoof is not armed on the bridge"
	case len(antispoofExempt) > 0:
		return nil, "anti-spoof exempts bridge ports with no binding (" + strings.Join(antispoofExempt, ",") + "), and a guest on one can send from any address"
	}
	doc := listTable("bridge", l2iso.BridgeTable)
	taps := map[string]map[string]bool{} // IPv4 -> TAPs bound to it
	for _, e := range doc.Elements(l2iso.SetTapIP) {
		if taps[e.Val] == nil {
			taps[e.Val] = map[string]bool{}
		}
		taps[e.Val][e.Tap] = true
	}
	taps6 := map[string]map[string]bool{} // IPv6 -> TAPs bound to it
	for _, e := range doc.Elements(l2iso.SetTapIP6) {
		v := e.Val
		if a, err := netip.ParseAddr(v); err == nil {
			v = a.String()
		}
		if taps6[v] == nil {
			taps6[v] = map[string]bool{}
		}
		taps6[v][e.Tap] = true
	}
	var out []string
	for ip, ts := range taps {
		if len(ts) != 1 {
			continue
		}
		ok := true
		if v6, has := l2iso.GuestIP6(ip); has {
			for t := range taps6[v6] {
				ok = ok && ts[t]
			}
		}
		if ok {
			out = append(out, ip)
		}
	}
	sort.Strings(out)
	return out, ""
}

// ---------------------------------------------------------------------------
// Peer reconciliation (infra/celld/PEERING.md)
// ---------------------------------------------------------------------------

// setPeerGroups records the heartbeat's answer and reports whether it changed.
//
// An ABSENT or empty field arrives here as nil, and that is load-bearing:
// reconcilePeerSets then withdraws every element. For an allowlist that is the
// correct reading of silence, and it is the opposite of how this agent treats a
// missing secretsEpochs feed — there, absence means "no opinion" and the host
// widens its reconcile. A heartbeat that did not COMPLETE never reaches this
// function at all, so a CP outage neither opens nor closes anything.
func setPeerGroups(groups []peerGroupWire) (changed bool) {
	l2Mu.Lock()
	defer l2Mu.Unlock()
	if peerGroupsEqual(peerGroups, groups) {
		return false
	}
	peerGroups = groups
	return true
}

// peerReconcileWake coalesces "a peer member just booted on this host" into
// one reconcile. Buffered 1 with a non-blocking send: any number of wakes
// before the loop runs cost one pass, and a pass reads the vms map fresh.
var peerReconcileWake = make(chan struct{}, 1)

// wakePeerReconcileIfMember is the GRANT counterpart of releaseTapBindings.
// Call it once a booting VM is in the vms map.
//
// A cell that restarts on this host comes back under the same sandbox id but
// on a new TAP, and releaseTapBindings withdrew its pairs at the stop. The
// heartbeat only reconciles when the CP's answer CHANGES, and a stop and a
// start that both complete between two beats leave the answer exactly as it
// was. Without this the new TAP has no peer elements until the 60 s tick:
// a minute of the ensemble acking through the bucket after every quick
// restart. It reports whether it woke the loop, for tests.
func wakePeerReconcileIfMember(sandboxID string) bool {
	if !isPeerMember(sandboxID) {
		return false
	}
	select {
	case peerReconcileWake <- struct{}{}:
	default:
	}
	return true
}

// isPeerMember reports whether the CP's last answer names the sandbox.
func isPeerMember(sandboxID string) bool {
	l2Mu.Lock()
	defer l2Mu.Unlock()
	for _, g := range peerGroups {
		for _, sid := range g.Sandboxes {
			if sid == sandboxID {
				return true
			}
		}
	}
	return false
}

// heartbeatWake asks heartbeatLoop for a beat now, off its 5 s tick. Buffered 1
// with a non-blocking send, like peerReconcileWake: a burst is one extra beat.
var heartbeatWake = make(chan struct{}, 1)

// beatEarlyForCell is the DELIVERY half of the CP dropping its group cache.
//
// A cell's start or stop completion drops the CP's peer-group cache, so the
// next beat carries the new group — but the next beat is 0-5 s away. Measured
// on dev after #1778: a restarted cell's neighbour reached it 2.2, 5.4, 2.3 and
// 2.3 s after it ran, every second of it the ensemble acking through the bucket.
// Peers share a host (PEERING.md), so the beat that delivers the change is THIS
// host's own, and it can be had as soon as the completion has landed.
//
// The stop direction matters as much: cell_stop.go picks handoff or preserve
// from the last group heard, so a neighbour that stops inside that window
// waits out a 15 s handoff to a peer that is already gone.
//
// Only for a cell, or a sandbox a group names: a beat is a full build, and
// every microVM create, stop and start on the host must not cost one. Call it
// once the CP has taken the completion. Reports whether it woke the loop.
func beatEarlyForCell(sandboxID string) bool {
	if sandboxID == "" || !(stopsDiskOnly(sandboxID) || isPeerMember(sandboxID)) {
		return false
	}
	select {
	case heartbeatWake <- struct{}{}:
	default:
	}
	return true
}

// peerGroupsEqual compares two wire answers exactly, including member ORDER.
// The CP sorts before sending precisely so this comparison is stable; treating
// a reordering as a change would rewrite nft elements on a beat that decided
// nothing, and celld reacts to a peer disappearing by reconfiguring its
// ensemble — the churn PEERING.md measured as the cause of every degrade.
func peerGroupsEqual(a, b []peerGroupWire) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i].ID != b[i].ID || len(a[i].Sandboxes) != len(b[i].Sandboxes) {
			return false
		}
		for j := range a[i].Sandboxes {
			if a[i].Sandboxes[j] != b[i].Sandboxes[j] {
				return false
			}
		}
	}
	return true
}

// resolvePeerGroups turns CP-declared sandbox IDs into the TAP/IP bindings this
// agent has actually created. Caller holds l2Mu; this takes vmsMu, which is the
// established order (ensureAntispoof -> desiredBindings does the same).
//
// A sandbox the CP names but this host does not run is SKIPPED, not an error:
// during a migration or a start the CP legitimately knows about a member before
// or after this agent does, and the next tick converges. A group left with
// fewer than two resolvable members authorises nothing.
// The agent's OWN ceiling on peer elements, which is not the control plane's.
//
// peerGroups.ts caps membership at 8 and groups at 32, and that cap is a policy
// decision about what peering should mean. This is a RESOURCE decision about
// what this host will spend, and the agent does not get to assume the CP
// applied its own limit — a regression there, or a CP newer than this agent,
// arrives here as a number.
//
// It matters because peer elements grow n², measured:
//
//		  8 members ->        112 elements,  25 µs   (the CP's cap)
//		 64 members ->      8,064 elements,   2.6 ms
//		256 members ->    130,560 elements,    53 ms
//	  1024 members ->  2,095,104 elements,   928 ms  -- to BUILD, before nft sees them
//
// And the loop this runs in is the same one that maintains ANTI-SPOOF for every
// sandbox on the host. So an implausible peer group does not merely break
// peering for one org; it stalls source validation for every other tenant on
// the box, cell or not. That blast radius is the reason for a ceiling here
// rather than trust in the sender.
//
// 8192 is 2x the CP's own element budget (peerGroups.ts
// PEER_GROUP_ELEMENT_BUDGET = 4096, costed with the same 2·n·(n−1)), so a
// stale or mis-resolved beat does not trip it, while the pathological case
// stays bounded.
//
// Truncation drops WHOLE GROUPS, never part of one: half a group is an
// allowlist nobody designed, and celld reacts to a peer it cannot reach by
// reconfiguring its ensemble. Dropping the group entirely puts that org on
// bucket acks — slower, correct, and the same state it is in today.
const maxPeerElemsPerHost = 8192

// peerElemCost is what a group of n members costs across both layers: n*(n-1)
// ordered pairs in the tap set, and the same again in the routed set.
func peerElemCost(n int) int { return 2 * n * (n - 1) }

func resolvePeerGroups() []l2iso.PeerGroup {
	if len(peerGroups) == 0 {
		return nil
	}
	vmsMu.Lock()
	defer vmsMu.Unlock()
	out := make([]l2iso.PeerGroup, 0, len(peerGroups))
	budget := maxPeerElemsPerHost
	dropped := 0
	for _, g := range peerGroups {
		members := make([]l2iso.Binding, 0, len(g.Sandboxes))
		for _, sid := range g.Sandboxes {
			v := vms[sid]
			if v == nil || v.tapName == "" {
				peerStats.MembersSkipped++
				continue
			}
			members = append(members, l2iso.Binding{Tap: v.tapName, IP: v.ip, MAC: v.mac})
		}
		if len(members) < 2 {
			continue
		}
		// Costed AFTER resolution, because only members this agent actually
		// bound can produce an element — a group naming a thousand sandboxes
		// that live on other hosts costs nothing here.
		cost := peerElemCost(len(members))
		if cost > budget {
			dropped++
			continue
		}
		budget -= cost
		out = append(out, l2iso.PeerGroup{ID: g.ID, Members: members})
	}
	if dropped > 0 {
		// LOUD, and every beat it stays true. An allowlist that silently
		// authorises less than it was told to is the kind of thing that gets
		// diagnosed as "celld is slow" for a week.
		log.Printf("[l2iso] WARN peer element budget %d exhausted: %d group(s) DROPPED and their sandboxes are NOT peered "+
			"(they fall back to bucket acks). This host resolved more peer members than the control plane should ever send.",
			maxPeerElemsPerHost, dropped)
	}
	return out
}

// reconcilePeerSets makes both peer sets agree with the CP's groups. Like
// ensureAntispoof it never returns an error and never gates schedulability, but
// its failure direction is the opposite one: anti-spoof failing leaves a hole
// in source validation, whereas this failing leaves guest-to-guest traffic
// DROPPED, which is the state the whole host is in today.
//
// Deletes are applied before adds so a withdrawn pair never overlaps a new one
// that happens to reuse an interface name.
func reconcilePeerSets() {
	l2Mu.Lock()
	defer l2Mu.Unlock()

	peerStats = peerReconcileStats{GroupsWanted: len(peerGroups), At: time.Now().UTC().Format(time.RFC3339)}
	groups := resolvePeerGroups()
	peerStats.GroupsResolved = len(groups)
	bdoc := listTable("bridge", l2iso.BridgeTable)
	fdoc := listTable("inet", l2iso.FilterTable)
	plan := l2iso.ReconcilePeers(groups,
		bdoc.PeerElements(l2iso.SetPeerPairs),
		fdoc.PeerElements(l2iso.SetPeerIPs))
	peerTotalsAcc.Reconciles++
	if plan.Empty() {
		return
	}
	fail := 0
	run := func(args []string, what string) {
		if out, err := runNft(args...); err != nil {
			fail++
			if peerStats.LastError == "" {
				peerStats.LastError = what + ": " + boundedErr(err, out)
			}
			log.Printf("[host-agent] WARN l2iso: %s: %v: %s", what, err, bytes.TrimSpace(out))
		}
	}
	for _, e := range plan.DelPairs {
		run(l2iso.DelPeerPairArgs(e), fmt.Sprintf("unpair %s . %s", e.A, e.B))
	}
	for _, e := range plan.DelIPs {
		run(l2iso.DelPeerIPArgs(e), fmt.Sprintf("unpair ip %s . %s", e.A, e.B))
	}
	for _, e := range plan.AddPairs {
		run(l2iso.AddPeerPairArgs(e), fmt.Sprintf("pair %s . %s", e.A, e.B))
	}
	for _, e := range plan.AddIPs {
		run(l2iso.AddPeerIPArgs(e), fmt.Sprintf("pair ip %s . %s", e.A, e.B))
	}
	peerStats.PairsAdded, peerStats.PairsDeleted = len(plan.AddPairs), len(plan.DelPairs)
	peerStats.IPsAdded, peerStats.IPsDeleted, peerStats.Failures = len(plan.AddIPs), len(plan.DelIPs), fail
	peerTotalsAcc.PairsAdded += len(plan.AddPairs)
	peerTotalsAcc.PairsDeleted += len(plan.DelPairs)
	peerTotalsAcc.IPsAdded += len(plan.AddIPs)
	peerTotalsAcc.IPsDeleted += len(plan.DelIPs)
	peerTotalsAcc.Failures += fail
	log.Printf("[host-agent] l2iso: peers reconciled over %d group(s) (+%d/-%d pairs, +%d/-%d ips, %d failure(s))",
		len(groups), len(plan.AddPairs), len(plan.DelPairs), len(plan.AddIPs), len(plan.DelIPs), fail)
}
