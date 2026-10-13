package main

// Host networking: bridge constants, IP-pool allocator, TAP setup/teardown.
//
// Per-host IP allocator over the full /16 (10.42.x.y):
//   .0/24 reserved for host (gateway, infra). Skip .0 and .255 octets on
//   each /24 (broadcast/network). nextIPNum advances; usedIPs is the
//   bitmap. IP_OFFSET shifts the start and IP_SLICE_SIZE bounds the
//   window, so each host can own a disjoint slice of the /16.
//
// WHY A DISJOINT SLICE MATTERS, beyond tidiness: a stopped sandbox carries
// its address inside its memory snapshot and cannot be re-addressed on
// restore (reclaimGuestIP's header explains why). So a cross-host resume
// arrives holding a fixed address, and succeeds only if THAT address is
// free on the target. With every host allocating from the same start, the
// low addresses are taken everywhere and there is no host to steer to.
//
// MAC encodes the last two octets of the IP (02:42:00:00:HI:LO) so the
// reverse mapping is recoverable on snapshot restore without a lookup.
//
// setupTAP is idempotent — if a TAP with this name already exists
// (orphan from a prior failed CH start), delete first. Avoids EBUSY
// collisions under burst.

import (
	"fmt"
	mrand "math/rand"
	"net"
	"os/exec"
	"strings"
	"sync"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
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
	ipMu     sync.Mutex
	ipOffset = parseEnvInt("IP_OFFSET", 0)
	// IP_SLICE_SIZE bounds how far past IP_OFFSET this host may allocate.
	//
	// IP_OFFSET alone only moves the START. nextIPNum wraps at ipMaxNum back to
	// ipMinNum, so a host that outlives its offset walks straight into the range
	// of the host below it — which is the one thing the offset exists to prevent.
	// A window makes the slice an actual slice: allocation wraps inside it, and
	// exhaustion is an error rather than a silent trespass.
	//
	// 0 (the default, and what every host runs today) means "the whole pool" and
	// leaves allocation byte-for-byte as it was.
	ipSliceSize = parseEnvInt("IP_SLICE_SIZE", 0)
	ipSliceMin  = sliceMinFor(ipOffset)
	ipSliceMax  = sliceMaxFor(ipOffset, ipSliceSize)
	nextIPNum   = ipSliceMin
	usedIPs     = map[int]bool{}
)

func init() { seedIPCursor() }

// seedIPCursor starts the allocation cursor at a random point in this host's
// window. It used to start at the window's first address on EVERY host-agent
// start, and a host-agent restart is routine (every deploy). Each restart then
// re-walked the lowest free addresses, so those addresses were reissued over and
// over: one low address sat in ~20 sandbox rows on one prod host. A random
// start spreads reuse across the whole window (65k addresses against ~13.5k
// boxes per host). The cursor still only moves forward, so within one process
// an address returns only after a full lap.
func seedIPCursor() {
	ipMu.Lock()
	defer ipMu.Unlock()
	nextIPNum = ipSliceMin + mrand.Intn(ipSliceMax-ipSliceMin+1)
}

// sliceMinFor/sliceMaxFor resolve the window this host allocates from. Both
// clamp into the pool: host.env is edited by hand, and a typo must not push
// allocation outside 10.42.0.0/16 or invert the window — either one ends in
// addresses the bridge does not route, or a host that cannot start a sandbox.
//
// Taken as arguments rather than read off the globals so the clamping is
// testable without reaching through the environment.
func sliceMinFor(offset int) int {
	n := ipMinNum + offset
	if n < ipMinNum || n > ipMaxNum {
		return ipMinNum
	}
	return n
}

func sliceMaxFor(offset, size int) int {
	if size <= 0 {
		return ipMaxNum
	}
	n := sliceMinFor(offset) + size - 1
	if n > ipMaxNum || n < sliceMinFor(offset) {
		return ipMaxNum
	}
	return n
}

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
	// Try every address in THIS HOST'S window, not the whole pool: a slice that
	// spills over on exhaustion is not a slice.
	for tries := 0; tries < (ipSliceMax - ipSliceMin + 1); tries++ {
		n := nextIPNum
		nextIPNum++
		if nextIPNum > ipSliceMax {
			nextIPNum = ipSliceMin
		}
		// Skip .0 and .255 host octets (broadcast/network addresses).
		lo := n & 0xff
		if lo == 0 || lo == 255 {
			continue
		}
		if usedIPs[n] {
			continue
		}
		// An address a resumable sandbox's stop-snap still carries is not free,
		// even when nothing holds it right now (see stopClaims).
		if len(stopClaims[n]) > 0 {
			continue
		}
		usedIPs[n] = true
		return n, encodeIP(n), guestMAC(n), nil
	}
	return 0, "", "", fmt.Errorf("no free IPs in this host's slice (%s-%s, IP_OFFSET=%d IP_SLICE_SIZE=%d)", encodeIP(ipSliceMin), encodeIP(ipSliceMax), ipOffset, ipSliceSize)
}

// guestMAC is the MAC for pool position n: 02:42:00:00:HI:LO.
func guestMAC(n int) string {
	return fmt.Sprintf("02:42:00:00:%02x:%02x", (n>>8)&0xff, n&0xff)
}

func releaseIP(o int) {
	ipMu.Lock()
	delete(usedIPs, o)
	ipMu.Unlock()
}

// guestMACToIP is the inverse of the MAC allocIP mints: 02:42:00:00:HI:LO ->
// 10.42.HI.LO. The encoding was chosen precisely so this direction exists
// without a lookup (see the file header, and allocIP's own comment) — a guest's
// MAC travels inside the snapshot, so it is the one piece of addressing that
// survives a restore, which neither the kernel command line nor a stop-meta
// does. reserveIPsFromLiveCH is the caller that needs it.
//
// Returns "" rather than a guess for anything that is not one of OUR pool
// addresses: a foreign NIC, a malformed MAC, the host/infra .0/24, or a .0/.255
// octet allocIP would never hand out. A wrong answer here would reserve an
// address no VM holds, which quietly shrinks the pool; "" only costs the caller
// the fallbacks it already has.
func guestMACToIP(mac string) string {
	hw, err := net.ParseMAC(strings.TrimSpace(mac))
	if err != nil || len(hw) != 6 {
		return ""
	}
	if hw[0] != 0x02 || hw[1] != 0x42 || hw[2] != 0x00 || hw[3] != 0x00 {
		return "" // not minted by allocIP
	}
	hi, lo := int(hw[4]), int(hw[5])
	if lo == 0 || lo == 255 {
		return "" // broadcast/network octet — allocIP skips these
	}
	n := (hi << 8) | lo
	if n < ipMinNum || n > ipMaxNum {
		return "" // host/infra .0/24, or outside the pool
	}
	return encodeIP(n)
}

// setupTAP creates a TAP, binds it to its allocated IP/MAC in the anti-spoof
// sets, and joins it to the bridge. The binding happens BETWEEN the create and
// the bridge join so the TAP is never on the segment without one: an unbound
// TAP would have every frame dropped once anti-spoof is armed.
//
// The master-then-up order is UNCHANGED on purpose. This is the hottest path in
// the agent and it carries an EBUSY-under-burst history (see the file header);
// reordering it buys nothing here.
func setupTAP(tapName, mac, ip string) error {
	// Idempotent: if a TAP with this name exists (orphan from a previous failed
	// create whose cleanup didn't run), delete it first. Avoids EBUSY collisions
	// under burst load. Anything actively using a TAP with this exact name was
	// already broken — its CH process needs cleanup anyway.
	exec.Command("ip", "link", "del", "dev", tapName).Run()
	if out, err := exec.Command("ip", "tuntap", "add", "dev", tapName, "mode", "tap").CombinedOutput(); err != nil {
		return fmt.Errorf("ip tuntap add %s: %w: %s", tapName, err, out)
	}
	stageTapBindings(tapName, l2iso.Binding{IP: ip, MAC: mac})
	cmds := [][]string{
		{"ip", "link", "set", "dev", tapName, "master", bridgeName},
		{"ip", "link", "set", "dev", tapName, "up"},
	}
	for _, c := range cmds {
		if out, err := exec.Command(c[0], c[1:]...).CombinedOutput(); err != nil {
			teardownTAP(tapName)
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
//
// Every binding is registered before the join. The clone path passes TWO: the
// new address AND the snapshot's baked address. reconfigure_net replies before
// the guest has actually flushed and re-added its address, so at attach time the
// guest is very likely still sourcing from the baked IP, and the hard
// verifyGuestOnIP gate runs immediately after. Binding only the new address
// would drop the guest's ARP and fail the clone. The baked entry is dropped by
// the next reconcile pass, which is authoritative per TAP.
func attachTAPBridge(tapName string, binds ...l2iso.Binding) error {
	stageTapBindings(tapName, binds...)
	if out, err := exec.Command("ip", "link", "set", "dev", tapName, "master", bridgeName).CombinedOutput(); err != nil {
		teardownTAP(tapName)
		return fmt.Errorf("attach %s to %s: %w: %s", tapName, bridgeName, err, out)
	}
	return nil
}

func teardownTAP(tapName string) {
	exec.Command("ip", "link", "del", "dev", tapName).Run()
	// Final egress read for this lifecycle, AFTER the link is gone so the guest
	// can send nothing more into it. Spooled, then the counter is deleted.
	meterReleaseTap(tapName)
	// Drop the anti-spoof bindings with the interface. Best effort; the 60s
	// reconcile is the real reaper.
	releaseTapBindings(tapName)
	// Clean any per-TAP egress chain on the way out. Remove the forward jump(s)
	// pointing at the chain FIRST — nft won't delete a referenced chain (it
	// fails silently), which would leak both the jump and the chain and let a
	// recycled IP inherit a dead sandbox's egress policy.
	chain := egressChainName(tapName)
	removeEgressJumps(chain)
	exec.Command("nft", "delete", "chain", "inet", "platinum_filter", chain).Run()
	// And the proxy half of the policy: the nat redirect rule plus the in-memory
	// registry entry and MITM authority. Same recycled-IP hazard as the jump
	// rules above (see releaseEgressProxyStateByTap).
	releaseEgressProxyStateByTap(tapName)
}
