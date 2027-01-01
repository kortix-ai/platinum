package main

// A burst's restores queue in the attach step (flags.restore_attach_fast).
//
// A restore's attach= (snapshot.go: the TAP's meter binding, the runner cache
// relay, the anti-spoof bindings and the bridge join) takes ~3 ms alone. In the
// 100-create burst on prod us-east (OVH, 2026-12-24 09:02Z) it grew with every
// restore already under way, before any delete reached the host: 3 ms for the
// first five, 83-128 ms by the 9th, 129 ms p50 and 248 ms p90 over the 50
// (525 ms max), of a restoreClone TOTAL of 769 / 882 ms. Two of its steps are
// work each start repeats on its own:
//
//   - The relay's firewall check (rcRelayFirewallAdmits) parsed the host's whole
//     `nft -j list ruleset` (57 KB on that host) for every start, under one
//     mutex: ~0.97 ms and 313 KB of garbage each, one start after another.
//     With the flag it is read once per refresh (rcrelay.Compile) and each start
//     evaluates its own probe outside the mutex: ~0.25 ms, in parallel.
//   - The bridge join forked `ip link set dev <tap> master pt-br0` for every
//     start: 50 at once in a netns on an idle 16-core box took 11 ms p50 and
//     16 ms p90 each. With the flag it is one rtnetlink request (RTM_NEWLINK,
//     IFLA_MASTER) from the agent, falling back to `ip` on any error.
//
// Off by default; the CP sends the flag on every heartbeat answer. Each
// restore's attach steps are logged on a [perf] attach-steps line either way.

import (
	"errors"
	"fmt"
	"log"
	"net"
	"os/exec"
	"sync"
	"sync/atomic"
	"time"

	"github.com/mdlayher/netlink"
	"golang.org/x/sys/unix"
)

// restoreAttachFast is the CP's flags.restore_attach_fast, as the last
// heartbeat answer carried it. Off until a CP says otherwise.
var restoreAttachFast atomic.Bool

// noteRestoreAttachFast applies the heartbeat's field. nil: the CP did not
// send it, and the setting stays as it was.
func noteRestoreAttachFast(v *bool) {
	if v == nil {
		return
	}
	if old := restoreAttachFast.Swap(*v); old != *v {
		log.Printf("[host-agent] restore attach: compiled relay firewall check and native bridge join = %v (flags.restore_attach_fast)", *v)
	}
}

// joinBridge puts tap on the bridge: one rtnetlink request with the flag
// (falling back to `ip` on any error), `ip link set ... master` without it.
// how is "native" or "ip".
func joinBridge(tap string) (how string, err error) {
	// PT_NET_NOSPAWN=1 (net_nospawn.go) asks for the native join on its own.
	if restoreAttachFast.Load() || netNoSpawn() {
		nerr := bridgeJoinNative(tap, bridgeName)
		if nerr == nil {
			netStepJoin.native.Add(1)
			return "native", nil
		}
		netStepJoin.fellBack.Add(1)
		log.Printf("[host-agent] %s: native bridge join failed (%v); joining with ip", tap, nerr)
	}
	netStepJoin.spawned.Add(1)
	return "ip", bridgeJoinIP(tap, bridgeName)
}

// The two joins, as variables so a test can see which ran.
var (
	bridgeJoinIP = func(tap, bridge string) error {
		if out, err := exec.Command("ip", "link", "set", "dev", tap, "master", bridge).CombinedOutput(); err != nil {
			return fmt.Errorf("%w: %s", err, out)
		}
		return nil
	}
	bridgeJoinNative = bridgeJoinNetlink
)

// bridgeIndex caches the bridge's ifindex: the bridge lives as long as the
// host's network does. A join that fails for any reason forgets it, so the
// next one looks it up again: a bridge deleted and recreated has a new index,
// and the stale one answers EINVAL, not ENODEV.
var bridgeIndex struct {
	sync.Mutex
	name string
	idx  int
}

func bridgeIfindex(bridge string) (int, error) {
	bridgeIndex.Lock()
	defer bridgeIndex.Unlock()
	if bridgeIndex.name == bridge && bridgeIndex.idx > 0 {
		return bridgeIndex.idx, nil
	}
	ifc, err := net.InterfaceByName(bridge)
	if err != nil {
		return 0, err
	}
	bridgeIndex.name, bridgeIndex.idx = bridge, ifc.Index
	return ifc.Index, nil
}

func forgetBridgeIfindex() {
	bridgeIndex.Lock()
	bridgeIndex.name, bridgeIndex.idx = "", 0
	bridgeIndex.Unlock()
}

// bridgeJoinRequest is the RTM_NEWLINK `ip link set dev <tap> master <bridge>`
// sends: the link named by IFLA_IFNAME (ifi_index 0), IFLA_MASTER the bridge.
func bridgeJoinRequest(tap string, masterIdx int) (netlink.Message, error) {
	ae := netlink.NewAttributeEncoder()
	ae.String(unix.IFLA_IFNAME, tap)
	ae.Uint32(unix.IFLA_MASTER, uint32(masterIdx))
	attrs, err := ae.Encode()
	if err != nil {
		return netlink.Message{}, err
	}
	hdr := make([]byte, unix.SizeofIfInfomsg) // AF_UNSPEC, index 0: the kernel finds the link by IFLA_IFNAME
	return netlink.Message{
		Header: netlink.Header{Type: unix.RTM_NEWLINK, Flags: netlink.Request | netlink.Acknowledge},
		Data:   append(hdr, attrs...),
	}, nil
}

func bridgeJoinNetlink(tap, bridge string) error {
	idx, err := bridgeIfindex(bridge)
	if err != nil {
		return fmt.Errorf("bridge %s: %w", bridge, err)
	}
	msg, err := bridgeJoinRequest(tap, idx)
	if err != nil {
		return err
	}
	c, err := netlink.Dial(unix.NETLINK_ROUTE, nil)
	if err != nil {
		return err
	}
	defer c.Close()
	if _, err := c.Execute(msg); err != nil {
		forgetBridgeIfindex()
		var oe *netlink.OpError
		if errors.As(err, &oe) {
			return fmt.Errorf("RTM_NEWLINK %s master %s (index %d): %w", tap, bridge, idx, oe)
		}
		return err
	}
	return nil
}

// attachTimings: TAP name -> *attachSteps, registered by a restore just before
// its attachTAPBridge, which fills in the bindings' and the join's times and
// removes the entry. Other callers register nothing and record nothing.
var attachTimings sync.Map

// attachSteps times a restore's attach steps for its [perf] attach-steps line.
type attachSteps struct {
	egress, meter, relay, l2, join time.Duration
	how                            string
}

func (a attachSteps) line(sandboxID string) string {
	ms := func(d time.Duration) int64 { return d.Milliseconds() }
	return fmt.Sprintf("[perf] %s attach-steps egress=%dms meter=%dms relay=%dms l2=%dms join=%dms(%s) fast=%v",
		sandboxID, ms(a.egress), ms(a.meter), ms(a.relay), ms(a.l2), ms(a.join), a.how, restoreAttachFast.Load())
}
