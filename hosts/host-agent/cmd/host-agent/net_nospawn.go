package main

// Sandbox network setup without helper processes (PT_NET_NOSPAWN=1, off by
// default).
//
// Every TAP a restore, boot or resume makes, and every one a delete removes,
// was an `ip` process: `ip -batch` for the restore's detached TAP (tuntap add,
// then up), `ip tuntap add` and `ip -batch` (master, then up) for a boot's or a
// resume's, `ip link del` for a stale or deleted one, and `ip neigh show` in
// the IP verify after each dial the guest did not answer. A burst runs them by
// the hundred on a host whose CPUs the guests are already using: the agent is
// a large process, each fork and exec waits for a CPU, and tapup= (the
// restore's IP and detached TAP, one `ip -batch`) was p50 20 / p90 115 ms on
// the prod OVH host in a 50-restore burst (2026-12-26), against 1 ms idle.
// Counted from that burst's perf task events (every exec, 33.7 s): ip 130,
// nft 321, tc 357 from the agent; networkctl 108, chrony-onoffline 100 and
// chronyc 100 from networkd-dispatcher; three udev helpers 208.
//
// With the flag the agent asks the kernel itself, with the same requests the
// commands send:
//
//   - a TAP: TUNSETIFF on /dev/net/tun with IFF_TAP|IFF_NO_PI|IFF_TUN_EXCL
//     (what iproute2's `ip tuntap add dev <tap> mode tap` passes), then
//     TUNSETPERSIST 1, and the fd closed: the same persistent, unowned TAP;
//   - up: RTM_NEWLINK with IFF_UP in ifi_flags and ifi_change;
//   - the bridge join: RTM_NEWLINK with IFLA_MASTER (restore_attach_fast.go's
//     request), then up, the two `ip -batch` lines in their order;
//   - a delete: RTM_DELLINK;
//   - the verify's neighbour read: one RTM_GETNEIGH for the address on the
//     bridge, printed as `ip neigh show <ip> dev pt-br0` prints it.
//
// Any native step that fails is logged (at most once a minute per step) and
// the command it replaces runs instead, so a kernel or permission difference
// costs speed, never a TAP. The links, their flags, their bridge port and the
// neighbour answer are the same either way (net_nospawn_netns_test.go reads
// them back from a real kernel under both settings).
//
// Two more per-sandbox process sources go with the flag:
//
//   - fair sharing switched off with a guest still redirecting into its IFB
//     (vm_fairshare.go): every TAP teardown woke a scan that ran one `tc
//     filter show` per link until it found that guest: 7 tc per delete on the
//     OVH host, where one guest from 2026-12-20 still redirects. A teardown's
//     wake now looks first at the link that kept the IFB last time, by its
//     ifindex; the full scan stays on the minute tick;
//   - networkd-dispatcher (net_dispatcher.go): on each TAP's state change it
//     runs `networkctl list` and `networkctl status`, and chrony's
//     onoffline hook (sh, then chronyc) on every TAP that goes up or away.
//     Nothing in the agent calls networkctl. The agent stops it while its
//     only hooks are chrony's, and starts it again when the flag goes.
//
// Not changed: nft. A restore of a sandbox without an egress policy runs none
// (its anti-spoof bindings and meter counter are native already); one with a
// policy commits its chain in one `nft -f -` transaction (applyEgressChain).
// A delete's meter and binding releases (about six nft per delete) belong to
// the teardown path and keep their order and their processes here.

import (
	"encoding/binary"
	"errors"
	"fmt"
	"log"
	"net"
	"os"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/mdlayher/netlink"
	"golang.org/x/sys/unix"
)

const envNetNoSpawn = "PT_NET_NOSPAWN"

// netNoSpawn reports PT_NET_NOSPAWN=1, read at each use (host.env changes with
// an agent restart; a test sets it with t.Setenv).
func netNoSpawn() bool { return strings.TrimSpace(os.Getenv(envNetNoSpawn)) == "1" }

// The native steps, vars so a test can fail one and see the command run.
var (
	tapAddNative    = tapAddIoctl
	linkUpNative    = linkUpNetlink
	linkDelNative   = linkDelNetlink
	neighShowNative = neighShowNetlink
)

// tunDev is the TUN/TAP clone device. A var for tests.
var tunDev = "/dev/net/tun"

// tapTunFlags is what `ip tuntap add dev <tap> mode tap` sets in TUNSETIFF's
// ifreq (iproute2 ip/iptuntap.c: IFF_NO_PI unless "pi", IFF_TAP for mode tap,
// IFF_TUN_EXCL so a device that exists already is refused with EBUSY).
const tapTunFlags = unix.IFF_TAP | unix.IFF_NO_PI | unix.IFF_TUN_EXCL

// tapAddIoctl creates a persistent TAP named name, down and on no bridge, as
// `ip tuntap add dev <name> mode tap` does: TUNSETIFF, TUNSETPERSIST 1, close.
// The fd is close-on-exec: a VM launched by another goroutine in between must
// not inherit a queue of this TAP, or its own TUNSETIFF would find it taken.
// If TUNSETPERSIST fails, the close removes the half-made device.
func tapAddIoctl(name string) error {
	ifr, err := unix.NewIfreq(name)
	if err != nil {
		return fmt.Errorf("tap name %q: %w", name, err)
	}
	ifr.SetUint16(tapTunFlags)
	fd, err := unix.Open(tunDev, unix.O_RDWR|unix.O_CLOEXEC, 0)
	if err != nil {
		return fmt.Errorf("open %s: %w", tunDev, err)
	}
	defer unix.Close(fd)
	if err := unix.IoctlIfreq(fd, unix.TUNSETIFF, ifr); err != nil {
		return fmt.Errorf("TUNSETIFF %s: %w", name, err)
	}
	if err := unix.IoctlSetInt(fd, unix.TUNSETPERSIST, 1); err != nil {
		return fmt.Errorf("TUNSETPERSIST %s: %w", name, err)
	}
	return nil
}

// linkRequest is an rtnetlink request for the link named name: ifi_index 0, so
// the kernel finds the link by IFLA_IFNAME (bridgeJoinRequest's form), with
// ifi_flags and ifi_change as given.
func linkRequest(typ netlink.HeaderType, name string, flags, change uint32) (netlink.Message, error) {
	ae := netlink.NewAttributeEncoder()
	ae.String(unix.IFLA_IFNAME, name)
	attrs, err := ae.Encode()
	if err != nil {
		return netlink.Message{}, err
	}
	hdr := make([]byte, unix.SizeofIfInfomsg) // AF_UNSPEC, type 0, index 0
	binary.NativeEndian.PutUint32(hdr[8:12], flags)
	binary.NativeEndian.PutUint32(hdr[12:16], change)
	return netlink.Message{
		Header: netlink.Header{Type: typ, Flags: netlink.Request | netlink.Acknowledge},
		Data:   append(hdr, attrs...),
	}, nil
}

// rtnlDial opens one rtnetlink socket for one step. A var for tests.
//
// No deadline, as the `ip` it replaces has none: a request waits for the RTNL
// lock behind every other link change on the host (a burst's deletes hold it
// for hundreds of ms), and one that timed out here could still be applied
// after its fallback command had run, which would then find the link in its
// way.
var rtnlDial = func() (*netlink.Conn, error) {
	return netlink.Dial(unix.NETLINK_ROUTE, nil)
}

func rtnlExec(msg netlink.Message) ([]netlink.Message, error) {
	c, err := rtnlDial()
	if err != nil {
		return nil, err
	}
	defer c.Close()
	return c.Execute(msg)
}

// linkUpNetlink is `ip link set dev <name> up`.
func linkUpNetlink(name string) error {
	msg, err := linkRequest(unix.RTM_NEWLINK, name, unix.IFF_UP, unix.IFF_UP)
	if err != nil {
		return err
	}
	if _, err := rtnlExec(msg); err != nil {
		return fmt.Errorf("RTM_NEWLINK %s up: %w", name, err)
	}
	return nil
}

// linkDelNetlink is `ip link del dev <name>`. ENODEV (gone already) is
// returned as is: the caller reads it as done.
func linkDelNetlink(name string) error {
	msg, err := linkRequest(unix.RTM_DELLINK, name, 0, 0)
	if err != nil {
		return err
	}
	if _, err := rtnlExec(msg); err != nil {
		return fmt.Errorf("RTM_DELLINK %s: %w", name, err)
	}
	return nil
}

// neighShowNetlink is `ip neigh show <ip> dev pt-br0`: one RTM_GETNEIGH for the
// address on the bridge (the kernel's neigh_get, Linux 4.20+), printed as ip
// prints it. No entry is "" (ip prints nothing), and so is an entry ip's
// default filter hides (NOARP only, or no state).
func neighShowNetlink(ip string) (string, error) {
	dst := net.ParseIP(ip).To4()
	if dst == nil {
		return "", fmt.Errorf("neighbour address %q is not IPv4", ip)
	}
	idx, err := bridgeIfindex(bridgeName)
	if err != nil {
		return "", fmt.Errorf("bridge %s: %w", bridgeName, err)
	}
	ae := netlink.NewAttributeEncoder()
	ae.Bytes(unix.NDA_DST, dst)
	attrs, err := ae.Encode()
	if err != nil {
		return "", err
	}
	hdr := make([]byte, unix.SizeofNdMsg)
	hdr[0] = unix.AF_INET
	binary.NativeEndian.PutUint32(hdr[4:8], uint32(idx))
	msgs, err := rtnlExec(netlink.Message{
		Header: netlink.Header{Type: unix.RTM_GETNEIGH, Flags: netlink.Request},
		Data:   append(hdr, attrs...),
	})
	if errors.Is(err, unix.ENOENT) {
		return "", nil
	}
	if err != nil {
		// A bridge recreated under the cached index answers ENODEV or EINVAL.
		forgetBridgeIfindex()
		return "", fmt.Errorf("RTM_GETNEIGH %s dev %s: %w", ip, bridgeName, err)
	}
	for _, m := range msgs {
		if m.Header.Type != unix.RTM_NEWNEIGH || len(m.Data) < unix.SizeofNdMsg {
			continue
		}
		return formatNeigh(ip, m.Data)
	}
	return "", nil
}

// formatNeigh prints one RTM_NEWNEIGH body as `ip neigh show <ip> dev <dev>`
// (iproute2 6.x) does: "<ip> lladdr <mac> [router ]<STATE...> ", byte for byte. The link-layer address is
// there only for a valid entry (the kernel sends it for NUD_VALID states), so
// neighResolved reads the two forms alike.
func formatNeigh(ip string, data []byte) (string, error) {
	state := binary.NativeEndian.Uint16(data[8:10])
	flags := data[10]
	// ip's default filter: every state but NOARP (and NONE), unless proxy.
	if state&^unix.NUD_NOARP == 0 && flags&unix.NTF_PROXY == 0 {
		return "", nil
	}
	ad, err := netlink.NewAttributeDecoder(data[unix.SizeofNdMsg:])
	if err != nil {
		return "", err
	}
	var lladdr net.HardwareAddr
	for ad.Next() {
		if ad.Type() == unix.NDA_LLADDR {
			lladdr = net.HardwareAddr(append([]byte(nil), ad.Bytes()...))
		}
	}
	if err := ad.Err(); err != nil {
		return "", err
	}
	// Every word with the space ip prints after it, the last one too.
	var b strings.Builder
	b.WriteString(ip + " ")
	if len(lladdr) > 0 {
		b.WriteString("lladdr " + lladdr.String() + " ")
	}
	if flags&unix.NTF_ROUTER != 0 {
		b.WriteString("router ")
	}
	for _, s := range []struct {
		bit  uint16
		name string
	}{{unix.NUD_INCOMPLETE, "INCOMPLETE"}, {unix.NUD_REACHABLE, "REACHABLE"}, {unix.NUD_STALE, "STALE"},
		{unix.NUD_DELAY, "DELAY"}, {unix.NUD_PROBE, "PROBE"}, {unix.NUD_FAILED, "FAILED"},
		{unix.NUD_NOARP, "NOARP"}, {unix.NUD_PERMANENT, "PERMANENT"}} {
		if state&s.bit != 0 {
			b.WriteString(s.name + " ")
		}
	}
	b.WriteString("\n")
	return b.String(), nil
}

// ── the steps the callers use ────────────────────────────────────────────────

// netStep counts one step's helper processes and its native requests, for the
// minute's [perf] net-helpers line.
type netStep struct {
	name                      string
	spawned, native, fellBack atomic.Int64
	lastWarn                  atomic.Int64 // unix seconds of the last fallback logged
}

var (
	netStepTap    = &netStep{name: "tap"}    // tuntap add (and up, detached)
	netStepJoin   = &netStep{name: "join"}   // master + up
	netStepDel    = &netStep{name: "del"}    // link del
	netStepNeigh  = &netStep{name: "neigh"}  // the verify's neighbour read
	netStepFairTC = &netStep{name: "fairtc"} // tc processes of the fair-share-off IFB scan
	netSteps      = []*netStep{netStepTap, netStepJoin, netStepDel, netStepNeigh, netStepFairTC}
)

// fallback logs (at most once a minute per step) that a native step failed and
// its command runs instead.
func (s *netStep) fallback(subject string, err error) {
	s.fellBack.Add(1)
	now := time.Now().Unix()
	if last := s.lastWarn.Load(); now-last >= 60 && s.lastWarn.CompareAndSwap(last, now) {
		log.Printf("[host-agent] WARN %s=1: native %s of %s failed (%v); running the command instead (%d such fallbacks so far)",
			envNetNoSpawn, s.name, subject, err, s.fellBack.Load())
	}
}

// tapCreate makes tap with `ip` or, with the flag, natively; up says whether it
// is also brought up (setupTAPDetached) or left down (createTapLink, which
// joins it to the bridge later). A native failure removes whatever it made, so
// the command finds no device in its way.
func tapCreate(tap string, up bool) ([]byte, error) {
	if netNoSpawn() {
		err := tapAddNative(tap)
		if err == nil && up {
			if err = linkUpNative(tap); err != nil {
				if derr := linkDelNative(tap); derr != nil && !errors.Is(derr, unix.ENODEV) {
					// Still there: the command below would fail on it, so let it.
					log.Printf("[host-agent] WARN %s: remove half-made %s: %v", envNetNoSpawn, tap, derr)
				}
			}
		}
		if err == nil {
			netStepTap.native.Add(1)
			return nil, nil
		}
		netStepTap.fallback(tap, err)
	}
	netStepTap.spawned.Add(1)
	if up {
		return runIPBatch(
			fmt.Sprintf("tuntap add dev %s mode tap", tap),
			fmt.Sprintf("link set dev %s up", tap),
		)
	}
	return runIPCmd("tuntap", "add", "dev", tap, "mode", "tap")
}

// tapJoinUp is joinTapBridge's two lines, master then up.
func tapJoinUp(tap string) ([]byte, error) {
	if netNoSpawn() {
		err := bridgeJoinNative(tap, bridgeName)
		if err == nil {
			err = linkUpNative(tap)
		}
		if err == nil {
			netStepJoin.native.Add(1)
			return nil, nil
		}
		// Both lines are safe to repeat: the same master again changes nothing.
		netStepJoin.fallback(tap, err)
	}
	netStepJoin.spawned.Add(1)
	return runIPBatch(
		fmt.Sprintf("link set dev %s master %s", tap, bridgeName),
		fmt.Sprintf("link set dev %s up", tap),
	)
}

// linkDel is delLinkIfPresent's delete: errors ignored, as `ip link del` ran.
func linkDel(name string) {
	if netNoSpawn() {
		err := linkDelNative(name)
		if err == nil || errors.Is(err, unix.ENODEV) {
			netStepDel.native.Add(1)
			return
		}
		netStepDel.fallback(name, err)
	}
	netStepDel.spawned.Add(1)
	runIPCmd("link", "del", "dev", name)
}

// neighShow is verifyNeigh's read.
func neighShow(ip string) string {
	if netNoSpawn() {
		out, err := neighShowNative(ip)
		if err == nil {
			netStepNeigh.native.Add(1)
			return out
		}
		netStepNeigh.fallback(ip, err)
	}
	netStepNeigh.spawned.Add(1)
	out, _ := runIPCmd("neigh", "show", ip, "dev", bridgeName)
	return string(out)
}

// runIPBatch is ipBatch. A var for tests.
var runIPBatch = ipBatch

// runIPCmd runs one `ip` command. A var for tests.
var runIPCmd = func(args ...string) ([]byte, error) {
	return exec.Command("ip", args...).CombinedOutput()
}

// ── the minute's line ────────────────────────────────────────────────────────

var netHelpersLoopOnce sync.Once

// startNetHelpersLoop logs, once a minute when any changed, how many helper
// processes the steps above started and how many ran natively: the count a
// burst's restores can be divided by, read from the journal alone.
func startNetHelpersLoop() {
	netHelpersLoopOnce.Do(func() {
		go func() {
			defer guard("netHelpersLoop")
			prev := map[string][3]int64{}
			for range time.Tick(time.Minute) {
				if line := netHelpersLine(prev); line != "" {
					log.Print(line)
				}
			}
		}()
	})
}

// netHelpersLine is the line for the counts since prev (updated), or "" when
// nothing moved.
func netHelpersLine(prev map[string][3]int64) string {
	var parts []string
	moved := false
	for _, s := range netSteps {
		now := [3]int64{s.spawned.Load(), s.native.Load(), s.fellBack.Load()}
		p := prev[s.name]
		d := [3]int64{now[0] - p[0], now[1] - p[1], now[2] - p[2]}
		prev[s.name] = now
		if d != [3]int64{} {
			moved = true
		}
		parts = append(parts, fmt.Sprintf("%s=%d/%d/%d", s.name, d[0], d[1], d[2]))
	}
	if !moved {
		return ""
	}
	return fmt.Sprintf("[perf] net-helpers 60s spawned/native/fellback %s nospawn=%v", strings.Join(parts, " "), netNoSpawn())
}
