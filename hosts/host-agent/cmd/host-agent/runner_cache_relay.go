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
// Lifecycle: bound when a boot or restore gives the VM its address (next to
// meterBindTap), closed when the VM goes down (volCloseAll), and reconciled
// against the running VMs at agent start and on the 60 s guard tick, so a
// restarted agent serves the VMs it adopted and a missed teardown is cleaned up.

import (
	"log"
	"net"
	"os"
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

func rcRelaySocketPath(sandboxID string) string {
	return filepath.Join(jailDirFor(sandboxID), "vsock.sock_"+strconv.Itoa(rcrelay.Port))
}

// rcRelayEnsure serves the VM's relay socket as guest ip, if it is not
// already. Never fails a boot: without the relay the VM reaches the cache
// over the bridge, as before.
func rcRelayEnsure(sandboxID, ip string) {
	if ip == "" || net.ParseIP(ip) == nil {
		return
	}
	upstream := runnerCacheRelaySocket()
	if upstream == "" {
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

// rcRelayReconcile gives every running VM its relay and closes the relays of
// VMs that are no longer running. Agent start (after recoverRunningVMs) and
// the guard tick.
func rcRelayReconcile() {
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
