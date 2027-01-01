package main

// The runner cache over vsock (internal/rcrelay): each VM's vsock port 18060
// leads to the host's runner cache, past the NIC's speed cap.
//
// A VM gets the relay when this host runs the runner cache, i.e. when the
// cache's relay socket exists (PT_RUNNER_CACHE_RELAY_SOCKET, default
// /var/platinum/data/runner-cache/relay.sock; "0" turns the relay off), and
// guests are allowed to reach the cache on the bridge: pt_guest_in
// (guestinput.go) lets the cache's port in (PT_GUEST_HOST_TCP_PORTS, or
// PT_GUEST_INPUT=audit). The relay is a second path to the same host service,
// so it follows the same operator gate and never opens the cache to guests
// the bridge path keeps out. The cache answers only runner VMs it can bind,
// so another sandbox that dials the port gets misses, exactly as it would on
// the bridge. Each VM's relay holds at most rcrelay.MaxConns connections.
//
// pt_guest_in is not the only gate on the bridge path: every base chain on the
// ingress, prerouting and input hooks sees a guest's connection to the cache,
// among them the host's own inet platinum_filter input (01-bootstrap.sh),
// which install-runner-cache.sh opens separately, iptables-nft's raw and
// mangle PREROUTING, and any chain an operator adds. An installation that
// denies guests the cache in any of them denies the relay too: the agent reads
// the live ruleset (nft -j list ruleset) and serves a VM's relay only when
// every base chain on that path would admit that VM's new connection to the
// cache on the bridge (rcrelay.FirewallAdmits, which denies whatever it cannot
// evaluate).
// The ruleset is re-read on every reconcile, so a firewall change reaches the
// relays within one guard tick: relays the firewall now denies are closed.
//
// Lifecycle: bound when a boot or restore gives the VM its address (next to
// meterBindTap), closed when the VM goes down (volCloseAll), and reconciled
// against the running VMs at agent start and on the 60 s guard tick, so a
// restarted agent serves the VMs it adopted and a missed teardown is cleaned up.

import (
	"fmt"
	"log"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/rcrelay"
)

const (
	defaultRunnerCacheRelaySocket = "/var/platinum/data/runner-cache/relay.sock"
	// defaultRunnerCachePort is the cache's bridge port (infra/runner-cache.env.example
	// PT_RUNNER_CACHE_PORT), the one pt_guest_in must let guests open.
	defaultRunnerCachePort = 7470
)

type rcRelayEntry struct {
	relay *rcrelay.Relay
	path  string
	ip    string
	at    time.Time
}

// rcRelayGrace: a relay younger than this is never reconciled away. A boot
// binds it before its VM joins vms[], and a tick in between must not close it.
const rcRelayGrace = 2 * time.Minute

var (
	rcRelaysMu sync.Mutex
	rcRelays   = map[string]*rcRelayEntry{}
)

// runnerCacheRelaySocket is the cache's relay socket, or "" when the relay is
// off or this host runs no runner cache.
func runnerCacheRelaySocket() string {
	p := strings.TrimSpace(os.Getenv("PT_RUNNER_CACHE_RELAY_SOCKET"))
	if p == "0" {
		return ""
	}
	if p == "" {
		p = defaultRunnerCacheRelaySocket
	}
	if fi, err := os.Stat(p); err != nil || fi.Mode()&os.ModeSocket == 0 {
		return ""
	}
	g, _ := guestInputConfig()
	if !rcRelayGuestsAllowed(g, runnerCachePort()) {
		return ""
	}
	return p
}

// runnerCachePort is the cache's bridge port: PT_RUNNER_CACHE_PORT when the
// agent's environment sets it, 7470 otherwise.
func runnerCachePort() int {
	if n, err := strconv.Atoi(strings.TrimSpace(os.Getenv("PT_RUNNER_CACHE_PORT"))); err == nil && n > 0 && n <= 65535 {
		return n
	}
	return defaultRunnerCachePort
}

// rcRelayGuestsAllowed: pt_guest_in lets guests open the cache's port on the
// bridge (audit mode, or the port is in PT_GUEST_HOST_TCP_PORTS).
func rcRelayGuestsAllowed(g l2iso.GuestInput, port int) bool {
	if g.Mode == l2iso.ModeAudit {
		return true
	}
	for _, e := range g.ExtraTCP {
		lo, hi, isRange := strings.Cut(e, "-")
		if !isRange {
			hi = lo
		}
		a, errA := strconv.Atoi(lo)
		b, errB := strconv.Atoi(hi)
		if errA == nil && errB == nil && a <= port && port <= b {
			return true
		}
	}
	return false
}

// rcRelayListRuleset reads the host's live ruleset. A var for tests.
var rcRelayListRuleset = func() ([]byte, error) {
	return exec.Command("nft", "-j", "list", "ruleset").Output()
}

// rcRelayRulesetMaxAge: a boot uses the ruleset the last reconcile read (one
// guard tick, 60 s, old at most) instead of running nft on the boot path; one
// older than this, or none, is read again first.
const rcRelayRulesetMaxAge = 3 * time.Minute

var (
	rcFwMu     sync.Mutex
	rcFwRaw    []byte
	rcFwErr    error
	rcFwAt     time.Time
	rcFwLogged string
	// rcFwGen counts the refreshes: two in the same clock tick are still two
	// rulesets.
	rcFwGen uint64
	// With flags.restore_attach_fast (restore_attach_fast.go): rcFwRaw read
	// once (rcrelay.Compile), for the ruleset of refresh rcFwPolGen.
	rcFwPol    *rcrelay.Policy
	rcFwPolErr error
	rcFwPolGen uint64
	// rcFwCompileMu: one compile per ruleset, the others wait for it.
	rcFwCompileMu sync.Mutex
)

// rcFwCompile reads a ruleset for rcRelayPolicy. A var for tests.
var rcFwCompile = rcrelay.Compile

// rcRelayRefreshFirewall re-reads the ruleset (reconcile: agent start and the
// guard tick).
func rcRelayRefreshFirewall() {
	raw, err := rcRelayListRuleset()
	rcFwMu.Lock()
	rcFwRaw, rcFwErr, rcFwAt = raw, err, time.Now()
	rcFwGen++
	rcFwMu.Unlock()
}

// rcRelayFirewallAdmits: would the host firewall let the VM at ip open the
// cache on the bridge? No when the ruleset cannot be read or evaluated.
func rcRelayFirewallAdmits(ip string) bool {
	src, err := netip.ParseAddr(ip)
	if err != nil {
		return false
	}
	rcFwMu.Lock()
	stale := rcFwAt.IsZero() || time.Since(rcFwAt) > rcRelayRulesetMaxAge
	rcFwMu.Unlock()
	if stale {
		rcRelayRefreshFirewall()
	}
	probe := rcrelay.Probe{
		Iface: bridgeName,
		Src:   src,
		Dst:   netip.MustParseAddr(hostGwIP),
		DPort: runnerCachePort(),
	}
	if restoreAttachFast.Load() {
		ok, why := rcRelayAdmitsCompiled(probe)
		rcFwMu.Lock()
		defer rcFwMu.Unlock()
		rcRelayLogDecision(ok, why)
		return ok
	}
	rcFwMu.Lock()
	defer rcFwMu.Unlock()
	ok, why := false, ""
	if rcFwErr != nil {
		why = "cannot read the host firewall: " + rcFwErr.Error()
	} else {
		ok, why, err = rcrelay.FirewallAdmits(rcFwRaw, probe)
		if err != nil {
			ok, why = false, err.Error()
		}
	}
	rcRelayLogDecision(ok, why)
	return ok
}

// rcRelayAdmitsCompiled is rcRelayFirewallAdmits' answer with
// flags.restore_attach_fast: the ruleset is read once per refresh
// (rcrelay.Compile, one compile while the others wait) and each VM's probe is
// evaluated outside rcFwMu. Without the flag every VM start parsed the whole
// `nft -j list ruleset` under rcFwMu, ~1 ms of CPU each on prod us-east's
// 57 KB ruleset, one start after another in a burst.
func rcRelayAdmitsCompiled(probe rcrelay.Probe) (bool, string) {
	pol, err := rcRelayPolicy()
	if err != nil {
		return false, err.Error()
	}
	return pol.Admits(probe)
}

// rcRelayPolicy is the compiled form of the ruleset last read, compiled on
// first use after each refresh.
func rcRelayPolicy() (*rcrelay.Policy, error) {
	current := func() (*rcrelay.Policy, error, bool) {
		rcFwMu.Lock()
		defer rcFwMu.Unlock()
		if rcFwErr != nil {
			return nil, fmt.Errorf("cannot read the host firewall: %w", rcFwErr), true
		}
		if rcFwPolGen == rcFwGen && (rcFwPol != nil || rcFwPolErr != nil) {
			return rcFwPol, rcFwPolErr, true
		}
		return nil, nil, false
	}
	if pol, err, ok := current(); ok {
		return pol, err
	}
	rcFwCompileMu.Lock()
	defer rcFwCompileMu.Unlock()
	if pol, err, ok := current(); ok {
		return pol, err
	}
	rcFwMu.Lock()
	raw, gen := rcFwRaw, rcFwGen
	rcFwMu.Unlock()
	pol, err := rcFwCompile(raw)
	rcFwMu.Lock()
	// A refresh that landed meanwhile keeps its own (newer) ruleset; this
	// compile serves the probes that read the older one.
	if rcFwGen == gen {
		rcFwPol, rcFwPolErr, rcFwPolGen = pol, err, gen
	}
	rcFwMu.Unlock()
	return pol, err
}

// rcRelayLogDecision logs a change of decision once, not every VM on every
// tick. rcFwMu held.
func rcRelayLogDecision(ok bool, why string) {
	if state := strconv.FormatBool(ok) + why; state != rcFwLogged {
		rcFwLogged = state
		if ok {
			log.Printf("[host-agent] runner cache relay: the host firewall admits guests to the cache on the bridge")
		} else {
			log.Printf("[host-agent] runner cache relay off: the host firewall denies guests the cache on the bridge (%s)", why)
		}
	}
}

func rcRelaySocketPath(sandboxID string) string {
	return filepath.Join(jailDirFor(sandboxID), "vsock.sock_"+strconv.Itoa(rcrelay.Port))
}

// rcRelayEnsure serves the VM's relay socket as guest ip, if it is not
// already, and closes it when the relay is no longer allowed (the cache's
// socket went away, or the host firewall now denies this guest the cache).
// Never fails a boot: without the relay the VM reaches the cache over the
// bridge, as before, or not at all where the firewall says so.
func rcRelayEnsure(sandboxID, ip string) {
	if ip == "" || net.ParseIP(ip) == nil {
		return
	}
	upstream := runnerCacheRelaySocket()
	if upstream == "" || !rcRelayFirewallAdmits(ip) {
		rcRelayStop(sandboxID)
		return
	}
	path := rcRelaySocketPath(sandboxID)
	rcRelaysMu.Lock()
	defer rcRelaysMu.Unlock()
	if e := rcRelays[sandboxID]; e != nil {
		if _, err := os.Stat(path); err == nil && e.ip == ip {
			return
		}
		// The jail was recreated under the listener, or the VM has a new address.
		e.relay.Close()
		delete(rcRelays, sandboxID)
	}
	// The jail exists for every boot and restore that calls this. Never create
	// it: a reconcile tick racing a teardown would otherwise bring back a jail
	// directory the teardown just removed, with the wrong mode.
	if fi, err := os.Stat(filepath.Dir(path)); err != nil || !fi.IsDir() {
		return
	}
	_ = os.Remove(path)
	ln, err := net.Listen("unix", path)
	if err != nil {
		log.Printf("[host-agent] %s: runner cache relay socket: %v", sandboxID, err)
		return
	}
	// Only CH connects here (as the vsock backend), like the vol helper socket.
	_ = os.Chmod(path, 0o600)
	chownForRunningCH(jailAPISock(sandboxID), path)
	rcRelays[sandboxID] = &rcRelayEntry{relay: rcrelay.Serve(ln, ip, upstream), path: path, ip: ip, at: time.Now()}
}

// rcRelayStop closes the VM's relay and its socket.
func rcRelayStop(sandboxID string) {
	rcRelaysMu.Lock()
	e := rcRelays[sandboxID]
	delete(rcRelays, sandboxID)
	rcRelaysMu.Unlock()
	if e != nil {
		e.relay.Close()
		_ = os.Remove(e.path)
	}
}

// rcRelayReconcile gives every running VM its relay, closes the relays of VMs
// that are no longer running, and those the host firewall now denies. Agent
// start (after recoverRunningVMs) and the guard tick.
func rcRelayReconcile() {
	if runnerCacheRelaySocket() != "" {
		rcRelayRefreshFirewall()
	}
	running := map[string]string{}
	vmsMu.Lock()
	for id, v := range vms {
		if v != nil && v.ip != "" {
			running[id] = v.ip
		}
	}
	vmsMu.Unlock()
	rcRelaysMu.Lock()
	var gone []string
	for id, e := range rcRelays {
		if _, ok := running[id]; !ok && time.Since(e.at) > rcRelayGrace {
			gone = append(gone, id)
		}
	}
	rcRelaysMu.Unlock()
	for _, id := range gone {
		rcRelayStop(id)
	}
	for id, ip := range running {
		rcRelayEnsure(id, ip)
	}
}
