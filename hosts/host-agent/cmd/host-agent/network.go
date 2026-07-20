package main

// Host networking: bridge constants, IP-pool allocator, TAP setup/teardown.
//
// Per-host IP allocator over the full /16 (10.42.x.y):
//   .0/24 reserved for host (gateway, infra). Skip .0 and .255 octets on
//   each /24 (broadcast/network). nextIPNum advances; usedIPs is the
//   bitmap. IP_OFFSET env shifts the start so multi-host on a shared
//   bridge can be disjoint.
//
// MAC encodes the last two octets of the IP (02:42:00:00:HI:LO) so the
// reverse mapping is recoverable on snapshot restore without a lookup.
//
// setupTAP is idempotent — if a TAP with this name already exists
// (orphan from a prior failed CH start), delete first. Avoids EBUSY
// collisions under burst.

import (
	"fmt"
	"os/exec"
	"sync"
)

const (
	bridgeName   = "pt-br0"
	hostGwIP     = "10.42.0.1"
	bridgeSubnet = "10.42.0.0/16" // the /16 allocIP() hands out; egress isolation drops traffic to it
	netmask      = "255.255.0.0"  // /16
	netmaskBits  = 16
	ipMaxNum     = (255 << 8) | 254
	ipMinNum     = (1 << 8) | 1
)

var (
	ipMu      sync.Mutex
	ipOffset  = parseEnvInt("IP_OFFSET", 0)
	nextIPNum = ((1 << 8) | 1) + ipOffset
	usedIPs   = map[int]bool{}
)

// encodeIP returns the dotted-quad for a numeric position in 10.42.X.Y.
func encodeIP(n int) string {
	return fmt.Sprintf("10.42.%d.%d", (n>>8)&0xff, n&0xff)
}

// allocIP returns (ipNum, ip, mac, error). The returned ipNum is the encoded
// position used for releaseIP. MAC encodes the last two octets of the IP so
// that mac↔ip is recoverable on snapshot restore: 02:42:00:00:HI:LO.
func allocIP() (int, string, string, error) {
	ipMu.Lock()
	defer ipMu.Unlock()
	// Try up to a wide window so we don't loop forever on a near-full pool.
	for tries := 0; tries < (ipMaxNum - ipMinNum + 1); tries++ {
		n := nextIPNum
		nextIPNum++
		if nextIPNum > ipMaxNum {
			nextIPNum = ipMinNum
		}
		// Skip .0 and .255 host octets (broadcast/network addresses).
		lo := n & 0xff
		if lo == 0 || lo == 255 {
			continue
		}
		if usedIPs[n] {
			continue
		}
		usedIPs[n] = true
		ip := encodeIP(n)
		hi := (n >> 8) & 0xff
		mac := fmt.Sprintf("02:42:00:00:%02x:%02x", hi, lo)
		return n, ip, mac, nil
	}
	return 0, "", "", fmt.Errorf("no free IPs in pool (/16 exhausted)")
}

func releaseIP(o int) {
	ipMu.Lock()
	delete(usedIPs, o)
	ipMu.Unlock()
}

func setupTAP(tapName, mac string) error {
	// Idempotent: if a TAP with this name exists (orphan from a previous failed
	// create whose cleanup didn't run), delete it first. Avoids EBUSY collisions
	// under burst load. Anything actively using a TAP with this exact name was
	// already broken — its CH process needs cleanup anyway.
	exec.Command("ip", "link", "del", "dev", tapName).Run()
	cmds := [][]string{
		{"ip", "tuntap", "add", "dev", tapName, "mode", "tap"},
		{"ip", "link", "set", "dev", tapName, "master", bridgeName},
		{"ip", "link", "set", "dev", tapName, "up"},
	}
	for _, c := range cmds {
		if out, err := exec.Command(c[0], c[1:]...).CombinedOutput(); err != nil {
			return fmt.Errorf("%v: %w: %s", c, err, out)
		}
	}
	return nil
}

// setupTAPDetached creates the TAP and brings it up but does NOT attach it to
// the bridge. Used by restoreClone: a memory-restored clone comes up holding the
// snapshot's BAKED guest IP until reconfigure_net (over vsock) moves it to a
// unique IP. If the tap were on the bridge during that window, every concurrent
// clone of the same template would answer ARP for the same baked IP → L2
// collision — which is why restoreClone used to serialize all clones behind a
// per-template mutex (the source of the multi-second "30s" stall under burst).
// Keeping the tap OFF the bridge until reconfigure_net completes removes the
// collision entirely, so clones run fully in parallel with no lock.
func setupTAPDetached(tapName, mac string) error {
	exec.Command("ip", "link", "del", "dev", tapName).Run()
	cmds := [][]string{
		{"ip", "tuntap", "add", "dev", tapName, "mode", "tap"},
		{"ip", "link", "set", "dev", tapName, "up"},
	}
	for _, c := range cmds {
		if out, err := exec.Command(c[0], c[1:]...).CombinedOutput(); err != nil {
			return fmt.Errorf("%v: %w: %s", c, err, out)
		}
	}
	return nil
}

// attachTAPBridge joins a (previously setupTAPDetached) TAP to the bridge. Call
// AFTER reconfigure_net has moved the guest off the baked IP onto its unique IP,
// so the guest joins the L2 network already at a non-colliding address.
func attachTAPBridge(tapName string) error {
	if out, err := exec.Command("ip", "link", "set", "dev", tapName, "master", bridgeName).CombinedOutput(); err != nil {
		return fmt.Errorf("attach %s to %s: %w: %s", tapName, bridgeName, err, out)
	}
	return nil
}

func teardownTAP(tapName string) {
	exec.Command("ip", "link", "del", "dev", tapName).Run()
	// Clean any per-TAP egress chain on the way out. Remove the forward jump(s)
	// pointing at the chain FIRST — nft won't delete a referenced chain (it
	// fails silently), which would leak both the jump and the chain and let a
	// recycled IP inherit a dead sandbox's egress policy.
	chain := egressChainName(tapName)
	removeEgressJumps(chain)
	exec.Command("nft", "delete", "chain", "inet", "platinum_filter", chain).Run()
}
