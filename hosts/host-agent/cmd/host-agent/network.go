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
	"encoding/base64"
	"fmt"
	"log"
	mrand "math/rand"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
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
	// Two passes. The first also skips the addresses the control plane says some
	// resumable sandbox of this host claims (cpClaimed): archived boxes have no
	// stop-meta here, so only the CP knows their addresses. If that leaves
	// nothing, the second pass ignores the CP set: a create must never fail on a
	// hint, and the set may be stale or over-broad.
	for pass := 0; pass < 2; pass++ {
		// Try every address in THIS HOST'S window, not the whole pool: a slice
		// that spills over on exhaustion is not a slice.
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
			// deferredIPs: a deleted VM's address whose TAP teardown a burst
			// held back (teardown_yield.go); usedIPs holds it too.
			if usedIPs[n] || deferredIPs[n] {
				continue
			}
			// An address a resumable sandbox's stop-snap still carries is not free,
			// even when nothing holds it right now (see stopClaims).
			if len(stopClaims[n]) > 0 {
				continue
			}
			// Nor one a snapshot template's forks wake up holding (template_ip_claims.go).
			if templateIPClaims[n] {
				continue
			}
			if pass == 0 && cpClaimed[n>>3]&(1<<(n&7)) != 0 {
				continue
			}
			usedIPs[n] = true
			return n, encodeIP(n), guestMAC(n), nil
		}
	}
	return 0, "", "", fmt.Errorf("no free IPs in this host's slice (%s-%s, IP_OFFSET=%d IP_SLICE_SIZE=%d)", encodeIP(ipSliceMin), encodeIP(ipSliceMax), ipOffset, ipSliceSize)
}

// cpClaimed is the bitmap of pool indices the control plane reports as claimed
// by a resumable sandbox of this host (bit n&7 of byte n>>3). Guarded by ipMu.
// Zero until the first refresh, and left as it was when a refresh fails: an
// unavailable or old control plane means today's behaviour, never a blocked create.
var cpClaimed [65536 / 8]byte
var cpClaimedHash string

// applyClaimedIPs installs a bitmap received from the control plane.
func applyClaimedIPs(b64, hash string) error {
	raw, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		return err
	}
	if len(raw) != len(cpClaimed) {
		return fmt.Errorf("claimed-ips bitmap is %d bytes, want %d", len(raw), len(cpClaimed))
	}
	ipMu.Lock()
	copy(cpClaimed[:], raw)
	cpClaimedHash = hash
	ipMu.Unlock()
	return nil
}

// refreshClaimedIPs asks the control plane for the claimed set, sending the hash
// it already holds so an unchanged set costs a few bytes.
func refreshClaimedIPs() error {
	ipMu.Lock()
	have := cpClaimedHash
	ipMu.Unlock()
	var resp struct {
		V         int    `json:"v"`
		Hash      string `json:"hash"`
		Count     int    `json:"count"`
		Bitmap    string `json:"bitmap"`
		Unchanged bool   `json:"unchanged"`
	}
	if err := postJSONTimeout("/internal/hosts/"+hostID+"/claimed-ips", map[string]string{"have": have}, &resp, 20*time.Second); err != nil {
		return err
	}
	if resp.V != 1 || resp.Unchanged {
		return nil
	}
	if err := applyClaimedIPs(resp.Bitmap, resp.Hash); err != nil {
		return err
	}
	log.Printf("[host-agent] control plane claims %d guest IP(s) on this host (hash %s); allocIP avoids them", resp.Count, resp.Hash)
	return nil
}

// claimedIPsLoop refreshes the set at start and every minute. A failure only logs:
// an old control plane answers 404, an unreachable one times out, and either way
// the last set (or none) stays in force.
func claimedIPsLoop() {
	for {
		if err := refreshClaimedIPs(); err != nil {
			log.Printf("[host-agent] claimed-ips refresh failed (keeping the last set): %v", err)
		}
		time.Sleep(time.Minute)
	}
}

// guestMAC is the MAC for pool position n: 02:42:00:00:HI:LO.
func guestMAC(n int) string {
	return fmt.Sprintf("02:42:00:00:%02x:%02x", (n>>8)&0xff, n&0xff)
}

func releaseIP(o int) {
	ipMu.Lock()
	delete(usedIPs, o)
	delete(liveHeldIP, o) // no hypervisor is on it any more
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
	if err := createTapLink(tapName); err != nil {
		return err
	}
	if err := fairShareAttachTap(tapName, mac); err != nil {
		teardownTAP(tapName)
		return err
	}
	stageTapBindings(tapName, l2iso.Binding{IP: ip, MAC: mac})
	if err := joinTapBridge(tapName); err != nil {
		teardownTAP(tapName)
		return err
	}
	return nil
}

// createTapLink replaces any stale link of that name with a fresh, unbridged TAP.
func createTapLink(tapName string) error {
	// Idempotent: if a TAP with this name exists (orphan from a previous failed
	// create whose cleanup didn't run), delete it first. Avoids EBUSY collisions
	// under burst load. Anything actively using a TAP with this exact name was
	// already broken — its CH process needs cleanup anyway.
	//
	// A deleted VM's teardown that a burst held back (teardown_yield.go) runs
	// first, so it can never reach this new TAP.
	claimDeferredTeardown(tapName)
	delLinkIfPresent(tapName)
	// `ip tuntap add`, or the same TAP made natively with PT_NET_NOSPAWN=1 (net_nospawn.go).
	if out, err := tapCreate(tapName, false); err != nil {
		return fmt.Errorf("ip tuntap add %s: %w: %s", tapName, err, out)
	}
	return nil
}

// joinTapBridge bridges a TAP and brings it up. Its anti-spoof bindings must
// already be staged: from here on its frames cross the bridge.
func joinTapBridge(tapName string) error {
	// One `ip` process runs both, in order: master, then up. `ip -batch` stops at
	// the first failing line and exits non-zero. With PT_NET_NOSPAWN=1 the two are
	// rtnetlink requests in the same order (net_nospawn.go).
	if out, err := tapJoinUp(tapName); err != nil {
		return fmt.Errorf("join %s to %s: %w: %s", tapName, bridgeName, err, out)
	}
	return nil
}

// tapNet is prepareTapNetwork's steps, swapped in tests to prove the ordering.
var tapNet = struct {
	createLink      func(tap string) error
	shape           func(tap, mac string) error
	joinBridge      func(tap string) error
	releaseBindings func(tap string)
	stageBindings   func(tap string, b l2iso.Binding)
	clearEgress     func(tap string)
	applyEgress     func(sandboxID, tap, ip string, w egresspolicy.Wire) error
	teardown        func(tap string)
}{
	createLink:      createTapLink,
	shape:           fairShareAttachTap,
	joinBridge:      joinTapBridge,
	releaseBindings: releaseTapBindings,
	stageBindings:   func(tap string, b l2iso.Binding) { stageTapBindings(tap, b) },
	clearEgress:     clearEgressZombie,
	applyEgress:     applyEgressPolicyToTap,
	teardown:        teardownTAP,
}

// prepareTapNetwork makes a sandbox's TAP ready for its VM to start on: the link,
// its anti-spoof bindings and its egress policy. Every ip and nft call is its own
// process (2-7 ms each on a quiet prod host, up to ~30 ms on a busy one), and the
// three live in independent places: the link, nft's bridge table (bindings keyed
// by TAP name) and nft's inet filter (the egress chain, keyed by guest address,
// never by interface). So the independent chains run at once instead of one after
// another (33 ms of serial calls in a prod resume, traced 2026-10-31). What stays
// ordered:
//   - a previous life's bindings are released before the new ones are staged:
//     the same TAP key;
//   - the bindings and the link both exist before the TAP joins the bridge, so the
//     TAP is never on the segment unbound (setupTAP's invariant);
//   - a previous life's egress jumps, chain and proxy state go before the policy
//     is applied, which re-creates them;
//   - all of it finishes before this returns, and the VM starts only after.
//
// clearZombies (a resume, whose TAP name and address are reused) also clears what
// teardownTAP clears. A create's TAP is new; createTapLink still drops a stale
// link. On any error everything is torn down, after every step has finished.
// policyErr is the egress policy's error, linkErr the link's or the bridge's.
func prepareTapNetwork(sandboxID, tap, mac, ip string, egress *egresspolicy.Wire, clearZombies bool) (linkErr, policyErr error) {
	// A new run of the guest starts its blocked log over (egressblocked.go).
	forgetBlocked(sandboxID)
	// A held-back teardown of this TAP name (teardown_yield.go) finishes before
	// any of the steps below, which run side by side.
	claimDeferredTeardown(tap)
	if clearZombies {
		// The link first, then the meter's final read of it, as teardownTAP does.
		delLinkIfPresent(tap)
		meterReleaseTap(tap)
	}
	linkDone := make(chan error, 1)
	go func() {
		err := tapNet.createLink(tap)
		if err == nil {
			// Fair sharing (vm_fairshare.go), a no-op while off: the TAP is
			// shaped before it joins the bridge and before its VM starts.
			err = tapNet.shape(tap, mac)
		}
		linkDone <- err
	}()
	policyDone := make(chan error, 1)
	go func() {
		if clearZombies {
			tapNet.clearEgress(tap)
		}
		if egress == nil {
			policyDone <- nil
			return
		}
		policyDone <- tapNet.applyEgress(sandboxID, tap, ip, *egress)
	}()
	if clearZombies {
		tapNet.releaseBindings(tap)
	}
	tapNet.stageBindings(tap, l2iso.Binding{IP: ip, MAC: mac})
	if linkErr = <-linkDone; linkErr == nil {
		linkErr = tapNet.joinBridge(tap)
	}
	policyErr = <-policyDone
	if linkErr != nil || policyErr != nil {
		tapNet.teardown(tap)
	}
	return linkErr, policyErr
}

// netClassDir lists every network interface the kernel has. A var for tests.
var netClassDir = "/sys/class/net"

// linkExists reports whether the kernel has an interface by this name.
func linkExists(name string) bool {
	_, err := os.Stat(filepath.Join(netClassDir, name))
	return err == nil
}

// delLinkIfPresent deletes the link only when it exists. Every `ip` call is a
// fork+exec, ~6 ms on a loaded 32-core host, and the TAP is absent on nearly
// every call: a resume used to delete the same absent TAP twice (teardownTAP
// then setupTAP) inside its network_setup phase (lane p50 77 ms, 2026-10-28).
func delLinkIfPresent(name string) {
	if linkExists(name) {
		linkDel(name) // `ip link del`, or RTM_DELLINK with PT_NET_NOSPAWN=1 (net_nospawn.go)
	}
}

// ipBatch runs `ip` commands, in order, in one process.
func ipBatch(lines ...string) ([]byte, error) {
	cmd := exec.Command("ip", "-batch", "-")
	cmd.Stdin = strings.NewReader(strings.Join(lines, "\n") + "\n")
	return cmd.CombinedOutput()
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
	claimDeferredTeardown(tapName) // teardown_yield.go, as createTapLink
	delLinkIfPresent(tapName)
	// One `ip -batch` (tuntap add, then up), or the same two natively with
	// PT_NET_NOSPAWN=1 (net_nospawn.go): this is a restore's tapup=.
	if out, err := tapCreate(tapName, true); err != nil {
		return fmt.Errorf("create detached %s: %w: %s", tapName, err, out)
	}
	if err := fairShareAttachTap(tapName, mac); err != nil {
		delLinkIfPresent(tapName)
		fairShareDetachTap(tapName)
		return err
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
	// A restore that logs its attach steps registered where they go (attachTimings).
	st, _ := attachTimings.LoadAndDelete(tapName)
	t0 := time.Now()
	stageTapBindings(tapName, binds...)
	t1 := time.Now()
	// `ip link set ... master`, or one rtnetlink request with flags.restore_attach_fast (restore_attach_fast.go).
	how, err := joinBridge(tapName)
	if a, ok := st.(*attachSteps); ok && a != nil {
		a.l2, a.join, a.how = t1.Sub(t0), time.Since(t1), how
	}
	if err != nil {
		teardownTAP(tapName)
		return fmt.Errorf("attach %s to %s: %w", tapName, bridgeName, err)
	}
	return nil
}

// teardownTAP removes a TAP and everything keyed on it, in the plain lock
// order. A start's or resume's own TAP cleanup (a stale TAP before setupTAP,
// a start that fails before its VM is registered) uses it, so that cleanup
// never waits behind other starts. A start that fails after registering is
// stopped through teardownVM, which yields: that create has already failed.
func teardownTAP(tapName string) { teardownTAPOrdered(tapName, false) }

// teardownTAPBehindStarts is teardownTAP for a VM that is going away (a
// delete, a stop, a dead or stale VM): its meter and bindings steps run nft
// processes under the two host-wide locks every VM start also takes, so with
// flags.net_locks_create_first they let queued starts go first
// (netlocks_create_first.go).
func teardownTAPBehindStarts(tapName string) { teardownTAPOrdered(tapName, true) }

func teardownTAPOrdered(tapName string, behindStarts bool) {
	delLinkIfPresent(tapName)
	// Its fair-share classes (vm_fairshare.go); its TAP filter went with it.
	fairShareDetachTap(tapName)
	// Final egress read for this lifecycle, AFTER the link is gone so the guest
	// can send nothing more into it. Spooled, then the counter is deleted.
	// Drop the anti-spoof bindings with the interface. Best effort; the 60s
	// reconcile is the real reaper.
	if behindStarts {
		meterReleaseTapBehindStarts(tapName)
		releaseTapBindingsBehindStarts(tapName)
	} else {
		meterReleaseTap(tapName)
		releaseTapBindings(tapName)
	}
	// And any per-TAP egress chain, its jumps and its proxy state.
	clearEgressZombie(tapName)
}

// clearEgressZombie removes a TAP's egress chain, its jumps and its proxy state:
// teardownTAP's egress half, also run by a resume before its policy is re-applied
// (prepareTapNetwork).
func clearEgressZombie(tapName string) {
	// Remove the forward jump(s) pointing at the chain FIRST — nft won't delete a
	// referenced chain (it fails silently), which would leak both the jump and the
	// chain and let a recycled IP inherit a dead sandbox's egress policy.
	chain := egressChainName(tapName)
	if tryEgressChainAbsent(chain) {
		// The kernel cannot have live jumps to a nonexistent chain. Stop has
		// normally already removed it; still release any independent proxy state.
		releaseEgressProxyStateByTap(tapName)
		return
	}
	removeEgressJumps(chain)
	// `nft delete chain` commits a ruleset transaction (~13 ms) even for an absent
	// chain, which is every TAP without an egress policy and every resume (the
	// stop already removed it). Listing the chain costs ~3 ms. Anything but a
	// clear "absent" still deletes, as before.
	if egressChainMayExist(chain) {
		exec.Command("nft", "delete", "chain", "inet", "platinum_filter", chain).Run()
	}
	// And the proxy half of the policy: the nat redirect rule plus the in-memory
	// registry entry and MITM authority. Same recycled-IP hazard as the jump
	// rules above (see releaseEgressProxyStateByTap).
	releaseEgressProxyStateByTap(tapName)
}

// egressChainMayExist is false only when nft says the chain is absent.
func egressChainMayExist(chain string) bool {
	out, err := exec.Command("nft", "list", "chain", "inet", "platinum_filter", chain).CombinedOutput()
	return err == nil || !strings.Contains(string(out), "No such file or directory")
}
