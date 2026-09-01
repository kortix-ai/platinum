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
	"os"
	"os/exec"
	"strings"
	"sync"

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
	l2Mu               sync.Mutex
	antispoofInstalled bool
	l2ModeBadLogged    bool
	l2LastUncovered    string
	// managedTaps spans the lifecycle gap between TAP creation and vms map
	// registration. It remains populated until teardown so reconciliation can
	// distinguish an agent-created TAP from an unaccounted bridge port. l2Mu
	// guards every access.
	managedTaps = map[string]struct{}{}
)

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
	if err := l2iso.VerifyL3(fdoc); err != nil {
		if out, aerr := runNftScript(l2iso.L3Ruleset()); aerr != nil {
			return fmt.Errorf("apply routed isolation (%v): %w: %s", err, aerr, bytes.TrimSpace(out))
		}
		if verr := l2iso.VerifyL3(listTable("inet", l2iso.FilterTable)); verr != nil {
			return fmt.Errorf("routed isolation not present after apply: %w", verr)
		}
		log.Printf("[host-agent] l2iso: installed chain inet %s %s (routed guest-to-guest drop live)", l2iso.FilterTable, l2iso.XtenantChain)
	}
	return nil
}

// ---------------------------------------------------------------------------
// Per-TAP set elements
// ---------------------------------------------------------------------------

// addTapBindings registers a TAP's allowed source addresses. Best effort: a
// failure here must never fail a spawn, and reconcileL2Sets repairs it within
// 60s. Called BEFORE the TAP joins the bridge so no unprotected frame ever
// reaches the segment.
func addTapBindings(tap string, binds ...l2iso.Binding) {
	for _, b := range binds {
		if b.IP != "" {
			if out, err := runNft(l2iso.AddElementArgs(l2iso.SetTapIP, l2iso.Elem{Tap: tap, Val: b.IP})...); err != nil {
				log.Printf("[host-agent] WARN l2iso: bind %s -> %s: %v: %s", tap, b.IP, err, bytes.TrimSpace(out))
			}
		}
		if b.MAC != "" {
			if out, err := runNft(l2iso.AddElementArgs(l2iso.SetTapMAC, l2iso.Elem{Tap: tap, Val: b.MAC})...); err != nil {
				log.Printf("[host-agent] WARN l2iso: bind %s -> %s: %v: %s", tap, b.MAC, err, bytes.TrimSpace(out))
			}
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
	l2Mu.Lock()
	defer l2Mu.Unlock()
	managedTaps[tap] = struct{}{}
	addTapBindings(tap, binds...)
}

// releaseTapBindings removes the TAP declaration and nft elements atomically
// with respect to reconciliation. The caller deletes the link first, so no
// bridge port can become uncovered when this function removes the declaration.
func releaseTapBindings(tap string) {
	if tap == "" {
		return
	}
	l2Mu.Lock()
	defer l2Mu.Unlock()
	delete(managedTaps, tap)
	delTapElems(tap)
}

// delTapElems drops every element belonging to a TAP from both sets. Takes only
// the TAP name because teardownTAP does (network.go), and most of its call
// sites have no IP in scope. Reconcile is the real reaper; this just keeps the
// steady state clean.
func delTapElems(tap string) {
	if tap == "" {
		return
	}
	doc := listTable("bridge", l2iso.BridgeTable)
	for _, set := range []string{l2iso.SetTapIP, l2iso.SetTapMAC} {
		for _, e := range doc.Elements(set) {
			if e.Tap != tap {
				continue
			}
			runNft(l2iso.DelElementArgs(set, e)...)
		}
	}
}

// desiredBindings snapshots the running VMs. This is the truth the sets are
// reconciled against.
func desiredBindings() []l2iso.Binding {
	vmsMu.Lock()
	defer vmsMu.Unlock()
	out := make([]l2iso.Binding, 0, len(vms))
	for _, v := range vms {
		if v == nil || v.tapName == "" {
			continue
		}
		out = append(out, l2iso.Binding{Tap: v.tapName, IP: v.ip, MAC: v.mac})
	}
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
func reconcileL2Sets() (covered bool, err error) {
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
			return false, fmt.Errorf("read %s: %w", brifDir, err)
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
	if !plan.Empty() {
		log.Printf("[host-agent] l2iso: sets reconciled (+%d/-%d ip, +%d/-%d mac)",
			len(plan.AddIP), len(plan.DelIP), len(plan.AddMAC), len(plan.DelMAC))
	}
	if applyFailed {
		log.Printf("[host-agent] l2iso: set reconcile had failures — reporting UNCOVERED so anti-spoof disarms " +
			"rather than arming over a TAP with no binding (retried next cycle)")
		return false, nil
	}
	return plan.Covered(), nil
}

// ensureAntispoof is PHASE B. It never gates schedulability and never returns
// an error: the worst outcome it allows is anti-spoof staying off, which leaves
// HOST-M5 open (a guest can still forge a source address to dodge its own
// egress policy) but keeps every guest reachable.
func ensureAntispoof() {
	l2Mu.Lock()
	defer l2Mu.Unlock()

	covered, err := reconcileL2Sets()
	if err != nil {
		log.Printf("[host-agent] WARN l2iso: cannot reconcile anti-spoof sets: %v (anti-spoof left as-is)", err)
		return
	}
	if !covered {
		// Recompute the uncovered list for the log; Reconcile already applied
		// everything it could.
		ports, _ := bridgePorts()
		ports = withManagedTaps(ports)
		doc := listTable("bridge", l2iso.BridgeTable)
		plan := l2iso.Reconcile(desiredBindings(), doc.Elements(l2iso.SetTapIP), doc.Elements(l2iso.SetTapMAC), ports)
		list := strings.Join(plan.Uncovered, ",")
		if list != l2LastUncovered {
			l2LastUncovered = list
			captureErr(fmt.Errorf("l2iso: anti-spoof disarmed, uncovered bridge ports: %s", list),
				"l2iso-uncovered", map[string]string{"host": hostID})
		}
		log.Printf("[host-agent] l2iso: anti-spoof DISARMED — bridge ports with no binding: %s "+
			"(cross-tenant drops stay up; egress policy is spoofable until this clears)", list)
		if out, ferr := runNftScript(l2iso.DisarmAntispoofScript()); ferr != nil {
			log.Printf("[host-agent] WARN l2iso: could not flush anti-spoof chain: %v: %s", ferr, bytes.TrimSpace(out))
		}
		antispoofInstalled = false
		return
	}
	l2LastUncovered = ""

	mode := l2Mode()
	doc := listTable("bridge", l2iso.BridgeTable)
	if antispoofInstalled && doc.RuleCount(l2iso.AntispoofChain) == len(l2iso.AntispoofRules(mode)) {
		return // steady state: no transaction
	}
	if out, err := runNftScript(l2iso.AntispoofScript(mode)); err != nil {
		log.Printf("[host-agent] WARN l2iso: anti-spoof apply failed: %v: %s", err, bytes.TrimSpace(out))
		antispoofInstalled = false
		return
	}
	if n := listTable("bridge", l2iso.BridgeTable).RuleCount(l2iso.AntispoofChain); n != len(l2iso.AntispoofRules(mode)) {
		log.Printf("[host-agent] WARN l2iso: anti-spoof read-back shows %d rules, expected %d", n, len(l2iso.AntispoofRules(mode)))
		antispoofInstalled = false
		return
	}
	antispoofInstalled = true
	log.Printf("[host-agent] l2iso: anti-spoof armed (mode=%s)", mode)
}
