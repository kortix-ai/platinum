package main

import (
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
)

// THE BRIDGE'S ARP RETRY (ensureBridgeNeighProbe).
//
// A warm fork (restoreClone) joins its TAP to the bridge while the guest is
// still moving onto its new address (reconfigure_net replies before the
// guest's flush and add), and verifyGuestOnIP then dials the new address to
// make the host resolve it. When that first ARP request reaches the guest
// before it owns the address, nothing answers, the neighbour entry sits
// INCOMPLETE, and the kernel asks again only after retrans_time_ms: 1000 ms by
// default. Dials in between do not send another request. So such a restore
// waited about a second for nothing.
//
// Prod 2026-12-10, a c100 burst (100 warm forks on 3 hosts, 18:10-18:19): the
// time restoreClone spends after reconf (TAP attach, verifyGuestOnIP, the net
// settle, the env write) was ~250 ms at p50 and 820-890 ms on 8% (.125) and
// 23% (.138) of the restores, which logged no net-settle wait. One of them:
// reconf done at +430 ms, TOTAL logged 1,030 ms later. That tail is the
// c100's p95/p99. Reproduced on kernel 6.8 (a bridge, a guest namespace on a
// port, verifyGuestOnIP's loop): with the defaults the verify passed ~1,055 ms
// in whenever the guest took its address after the first request; with these
// values, 29-104 ms after the guest had it.
//
// Ask every 100 ms instead, on the bridge only (its neighbours are this host's
// guests; the TAPs carry no IPv4 address). The windows stay what they were: an
// address that answers nobody still fails after 3 s (30 x 100 ms broadcast),
// and a known guest that stops answering still gets 3 s of unicast probes
// (30 x 100 ms) after delay_first_probe_time. Only how often it is asked
// changes: ~10 ARP frames a second on the local segment while an address is
// unresolved, instead of 1.
//
// PT_BRIDGE_NEIGH_RETRY=off (host.env) puts the kernel's defaults back on the
// next pass (within 30 s), without a reboot: the values live on the bridge, not
// in this process, so a code revert alone would leave them.
const (
	bridgeNeighRetransMs = 100
	bridgeNeighSolicit   = 30
)

// bridgeNeighRoot is /proc/sys/net/ipv4/neigh; a test points it at a temp dir.
var bridgeNeighRoot = "/proc/sys/net/ipv4/neigh"

var bridgeNeighWarned sync.Once

// bridgeNeighWant is what ensureBridgeNeighProbe writes: the retry above, or
// the kernel's defaults when PT_BRIDGE_NEIGH_RETRY is off.
func bridgeNeighWant() [3]struct {
	key string
	val int
} {
	type kv = struct {
		key string
		val int
	}
	switch strings.ToLower(strings.TrimSpace(os.Getenv("PT_BRIDGE_NEIGH_RETRY"))) {
	case "off", "0", "false", "no":
		return [3]kv{{"retrans_time_ms", 1000}, {"mcast_solicit", 3}, {"ucast_solicit", 3}}
	}
	retrans, solicit := bridgeNeighRetry()
	return [3]kv{{"retrans_time_ms", retrans}, {"mcast_solicit", solicit}, {"ucast_solicit", solicit}}
}

// bridgeNeighRetry is the retry ensureBridgeNeighProbe writes: every
// bridgeNeighRetransMs, or PT_BRIDGE_NEIGH_RETRANS_MS (10-1000, host.env) when
// set. The solicits scale with it so the windows stay ~3 s: an address that
// answers nobody still fails after 3 s, a known guest still gets 3 s of unicast
// probes. At 20 ms a restore's verifyGuestOnIP dial passes within ~20 ms of the
// guest taking its address instead of up to 100 ms (~50 ARP frames a second on
// the local segment while an address is unresolved).
func bridgeNeighRetry() (retransMs, solicit int) {
	retransMs = bridgeNeighRetransMs
	if v, err := strconv.Atoi(strings.TrimSpace(os.Getenv("PT_BRIDGE_NEIGH_RETRANS_MS"))); err == nil && v >= 10 && v <= 1000 {
		retransMs = v
	}
	solicit = (bridgeNeighRetransMs*bridgeNeighSolicit + retransMs - 1) / retransMs
	return retransMs, max(solicit, 3)
}

// ensureBridgeNeighProbe sets the bridge's neighbour retry (above). Best effort
// and idempotent: the bridge may not exist yet, and it runs every 30 s beside
// ensureBridgeGateway6, so a recreated bridge gets it back. Answers how many
// values it wrote.
func ensureBridgeNeighProbe(iface string) int {
	dir := filepath.Join(bridgeNeighRoot, iface)
	if _, err := os.Stat(dir); err != nil {
		return 0 // no bridge yet
	}
	var changed []string
	for _, w := range bridgeNeighWant() {
		p := filepath.Join(dir, w.key)
		cur, err := os.ReadFile(p)
		if err == nil && strings.TrimSpace(string(cur)) == strconv.Itoa(w.val) {
			continue
		}
		if err := os.WriteFile(p, []byte(strconv.Itoa(w.val)), 0o644); err != nil {
			bridgeNeighWarned.Do(func() {
				log.Printf("[host-agent] WARN bridge neigh: %s=%d on %s: %v (further failures not logged)", w.key, w.val, iface, err)
			})
			continue
		}
		changed = append(changed, w.key+"="+strconv.Itoa(w.val))
	}
	if len(changed) > 0 {
		log.Printf("[host-agent] bridge neigh: %s %s", iface, strings.Join(changed, " "))
	}
	return len(changed)
}
