package main

// Native (netlink/ioctl) guest network configuration — zero userland deps.
//
// Why: reconfigure_net used to shell out to `ip`. Slim images (debian:12-slim,
// alpine without iproute2, distroless+shell) don't ship it; the builder's
// chroot apt-install is best-effort; the host's copied `ip` (pt-ip) needs a
// newer glibc than the image has; the python fallback needs python. Net
// result, caught live 2026-06-10: templates from such images had NO in-guest
// networking — cold boots couldn't reach the internet and stateful forks
// failed the host's IP verify (failed-start). vsock exec masked all of it.
//
// The agent is the ONE binary guaranteed present in every guest (static,
// CGO_ENABLED=0), so it owns the network natively: RTM_DELADDR/NEWADDR/
// NEWROUTE over NETLINK_ROUTE + SIOCSIFFLAGS for link-up. The `ip` command
// chain remains as a fallback if any netlink step errors.

import (
	"encoding/binary"
	"fmt"
	"log"
	"net"
	"net/netip"
	"os"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

// ── tiny netlink writer ─────────────────────────────────────────────

type nlBuilder struct{ b []byte }

func (n *nlBuilder) hdr(typ, flags uint16) {
	n.b = make([]byte, syscall.NLMSG_HDRLEN)
	binary.LittleEndian.PutUint16(n.b[4:], typ)
	binary.LittleEndian.PutUint16(n.b[6:], flags)
	binary.LittleEndian.PutUint32(n.b[8:], 1) // seq
}

func (n *nlBuilder) raw(p []byte) { n.b = append(n.b, p...) }

func (n *nlBuilder) attr(typ uint16, payload []byte) {
	alen := 4 + len(payload) // rtattr header (len u16 + type u16) is 4 bytes
	a := make([]byte, 4)
	binary.LittleEndian.PutUint16(a[0:], uint16(alen))
	binary.LittleEndian.PutUint16(a[2:], typ)
	n.b = append(n.b, a...)
	n.b = append(n.b, payload...)
	for len(n.b)%syscall.RTA_ALIGNTO != 0 {
		n.b = append(n.b, 0)
	}
}

func (n *nlBuilder) finish() []byte {
	binary.LittleEndian.PutUint32(n.b[0:], uint32(len(n.b)))
	return n.b
}

// nlTalk sends one netlink-route message and waits for the kernel ACK
// (NLMSG_ERROR with code 0). Anything else is an error.
func nlTalk(msg []byte) error {
	fd, err := syscall.Socket(syscall.AF_NETLINK, syscall.SOCK_RAW, syscall.NETLINK_ROUTE)
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
	sa := &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK}
	if err := syscall.Sendto(fd, msg, 0, sa); err != nil {
		return err
	}
	buf := make([]byte, 4096)
	nr, _, err := syscall.Recvfrom(fd, buf, 0)
	if err != nil {
		return err
	}
	msgs, err := syscall.ParseNetlinkMessage(buf[:nr])
	if err != nil {
		return err
	}
	for _, m := range msgs {
		if m.Header.Type == syscall.NLMSG_ERROR {
			code := int32(binary.LittleEndian.Uint32(m.Data[0:4]))
			if code == 0 {
				return nil
			}
			return fmt.Errorf("netlink error %d", code)
		}
	}
	return nil
}

// ── operations ──────────────────────────────────────────────────────

// ifaddrmsg: family, prefixlen, flags, scope (4 × u8) + index (u32)
func ifaddrmsg(family, prefix, scope byte, index uint32) []byte {
	p := make([]byte, 8)
	p[0], p[1], p[2], p[3] = family, prefix, 0, scope
	binary.LittleEndian.PutUint32(p[4:], index)
	return p
}

// addrFlush removes every IPv4 address from the interface (the fork keeps
// the snapshot-baked IP otherwise — duplicate L2 addresses across clones).
func addrFlush(index int) error {
	tab, err := syscall.NetlinkRIB(syscall.RTM_GETADDR, syscall.AF_INET)
	if err != nil {
		return err
	}
	msgs, err := syscall.ParseNetlinkMessage(tab)
	if err != nil {
		return err
	}
	for _, m := range msgs {
		if m.Header.Type != syscall.RTM_NEWADDR || len(m.Data) < 8 {
			continue
		}
		if binary.LittleEndian.Uint32(m.Data[4:8]) != uint32(index) {
			continue
		}
		var b nlBuilder
		b.hdr(syscall.RTM_DELADDR, syscall.NLM_F_REQUEST|syscall.NLM_F_ACK)
		b.raw(m.Data) // echo the ifaddrmsg + attrs straight back as the delete
		if err := nlTalk(b.finish()); err != nil {
			return err
		}
	}
	return nil
}

func addrAdd(index int, ip net.IP, prefix int) error {
	var b nlBuilder
	b.hdr(syscall.RTM_NEWADDR, syscall.NLM_F_REQUEST|syscall.NLM_F_ACK|syscall.NLM_F_CREATE|syscall.NLM_F_REPLACE)
	b.raw(ifaddrmsg(syscall.AF_INET, byte(prefix), syscall.RT_SCOPE_UNIVERSE, uint32(index)))
	v4 := ip.To4()
	b.attr(syscall.IFA_LOCAL, v4)
	b.attr(syscall.IFA_ADDRESS, v4)
	return nlTalk(b.finish())
}

func routeReplaceDefault(index int, gw net.IP) error {
	var b nlBuilder
	b.hdr(syscall.RTM_NEWROUTE, syscall.NLM_F_REQUEST|syscall.NLM_F_ACK|syscall.NLM_F_CREATE|syscall.NLM_F_REPLACE)
	// rtmsg: family, dst_len, src_len, tos, table, protocol, scope, type + flags(u32)
	rt := make([]byte, 12)
	rt[0] = syscall.AF_INET
	rt[4] = syscall.RT_TABLE_MAIN
	rt[5] = syscall.RTPROT_BOOT
	rt[6] = syscall.RT_SCOPE_UNIVERSE
	rt[7] = syscall.RTN_UNICAST
	b.raw(rt)
	b.attr(syscall.RTA_GATEWAY, gw.To4())
	oif := make([]byte, 4)
	binary.LittleEndian.PutUint32(oif, uint32(index))
	b.attr(syscall.RTA_OIF, oif)
	return nlTalk(b.finish())
}

// ifUp sets IFF_UP|IFF_RUNNING via ioctl (SIOCSIFFLAGS).
func ifUp(name string) error {
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_DGRAM, 0)
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
	var ifr [40]byte
	copy(ifr[:16], name)
	// SIOCGIFFLAGS
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), syscall.SIOCGIFFLAGS, uintptr(unsafe.Pointer(&ifr))); e != 0 {
		return e
	}
	flags := binary.LittleEndian.Uint16(ifr[16:])
	flags |= syscall.IFF_UP | syscall.IFF_RUNNING
	binary.LittleEndian.PutUint16(ifr[16:], flags)
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), syscall.SIOCSIFFLAGS, uintptr(unsafe.Pointer(&ifr))); e != 0 {
		return e
	}
	return nil
}

// ifSetMAC sets the interface hardware address via SIOCSIFHWADDR. The link must
// be DOWN for the kernel to accept the change, so we clear IFF_UP here;
// netconfApply's ifUp brings it back up afterward.
//
// Why this exists: a memory-restored clone keeps the MAC its kernel cached at
// the snapshot's original boot, so EVERY clone of a template restores with the
// SAME baked MAC. On one host bridge, many clones sharing one MAC means the
// bridge/neighbor table can deliver UNICAST to only one of them — the others
// receive broadcast only, so inbound TCP (e.g. the daemon's :8000) never arrives
// and the box looks "stuck" (proven: 4/4 shared-MAC clones stall, 4/4 unique-MAC
// clones healthy). Applying the host-allocated unique newMac per clone removes
// the collision. Restore-only: cold boots already get a unique device MAC.
func ifSetMAC(name string, mac net.HardwareAddr) error {
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_DGRAM, 0)
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
	var ifr [40]byte
	copy(ifr[:16], name)
	// link DOWN (required before SIOCSIFHWADDR)
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), syscall.SIOCGIFFLAGS, uintptr(unsafe.Pointer(&ifr))); e != 0 {
		return e
	}
	flags := binary.LittleEndian.Uint16(ifr[16:])
	binary.LittleEndian.PutUint16(ifr[16:], flags&^uint16(syscall.IFF_UP))
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), syscall.SIOCSIFFLAGS, uintptr(unsafe.Pointer(&ifr))); e != 0 {
		return e
	}
	// ifr_hwaddr = sockaddr{ sa_family=ARPHRD_ETHER(1), sa_data[0:6]=mac }
	var hw [40]byte
	copy(hw[:16], name)
	binary.LittleEndian.PutUint16(hw[16:], 1) // ARPHRD_ETHER
	copy(hw[18:24], mac)
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), syscall.SIOCSIFHWADDR, uintptr(unsafe.Pointer(&hw))); e != 0 {
		return e
	}
	return nil
}

// ipv6ConfDir holds the kernel's per-interface IPv6 settings; a test points it
// at a fake root.
var ipv6ConfDir = "/proc/sys/net/ipv6/conf"

// dadOff turns IPv6 duplicate address detection off on iface before its link
// is bounced for a new MAC. The bounce re-adds the link-local address, and
// with DAD on it stays tentative for 1-2 s and then changes its flags while
// the restored guest's workload already runs: Chromium read that as a network
// change and failed navigations with net::ERR_NETWORK_CHANGED (the host
// agent's setGuestMACScript, which does the same on images that ship `ip`,
// says more). The MAC, and so the link-local address, is host-allocated and
// unique. Best-effort: a kernel without IPv6 has no such file.
func dadOff(iface string) {
	_ = os.WriteFile(ipv6ConfDir+"/"+iface+"/accept_dad", []byte("0\n"), 0o644)
}

// The kernel operations netconfApply makes, as variables so a test can record
// their order without a kernel.
var (
	nlInterfaceByName = net.InterfaceByName
	nlSetMAC          = ifSetMAC
	nlIPv4Prefixes    = ipv4Prefixes
	nlAddrFlush       = addrFlush
	nlIfUp            = ifUp
	nlLinkSync        = linkSync
	nlLinkSettle      = waitLinkSettled
	nlAddrAdd         = addrAdd
	nlRouteDefault    = routeReplaceDefault
)

// netconfApply is the full native sequence: set the unique per-clone MAC (restore
// clones share the snapshot's baked MAC otherwise — see ifSetMAC), flush old IPv4
// addrs, link up (lo too — harmless if already up), wait for a bounced link to
// settle, beforeIPv4 (reconfigure_net's IPv6 half), then the IPv4 address and the
// default route via gw.
//
// The IPv4 address goes on last because it is what the host's verify reads: once
// the guest answers on it, the create is handed out. A MAC change bounces the link,
// and the kernel creates eth0's IPv6 link-local address only when the carrier
// returns; with IPv4 added first, the verify could pass before that, and a restored
// Chromium saw the new address after the create had answered and failed a
// navigation with net::ERR_NETWORK_CHANGED (prod 2026-12-09: 9 of 11 fresh
// browsers had the address appear 30-163 ms after the create returned).
//
// An interface already holding exactly ip/prefix keeps it: the host re-sends
// reconfigure_net every ~50 ms until it sees the guest, and a flush and re-add
// each time is itself an address change.
func netconfApply(iface, ipStr string, prefix int, gwStr, macStr string, beforeIPv4 func()) error {
	ifi, err := nlInterfaceByName(iface)
	if err != nil {
		return fmt.Errorf("iface %s: %w", iface, err)
	}
	ip := net.ParseIP(ipStr)
	if ip == nil || ip.To4() == nil {
		return fmt.Errorf("bad ip %q", ipStr)
	}
	want := netip.PrefixFrom(netip.AddrFrom4([4]byte(ip.To4())), prefix)
	bounced := false
	if macStr != "" {
		mac, merr := net.ParseMAC(macStr)
		if merr != nil {
			return fmt.Errorf("bad mac %q: %w", macStr, merr)
		}
		// Idempotent: only restamp when it differs, so the host's retried
		// reconfigure_net calls (verifyGuestOnIP re-issues every ~50ms) don't
		// bounce the link each round.
		if ifi.HardwareAddr.String() != mac.String() {
			dadOff(iface)
			if err := nlSetMAC(iface, mac); err != nil {
				return fmt.Errorf("set mac: %w", err)
			}
			bounced = true
		}
	}
	have, err := nlIPv4Prefixes(ifi)
	if err != nil {
		return fmt.Errorf("list: %w", err)
	}
	keep := len(have) == 1 && have[0] == want
	if !keep {
		if err := nlAddrFlush(ifi.Index); err != nil {
			return fmt.Errorf("flush: %w", err)
		}
	}
	_ = nlIfUp("lo")
	if err := nlIfUp(iface); err != nil {
		return fmt.Errorf("link up: %w", err)
	}
	if bounced {
		nlLinkSettle(iface)
	}
	if beforeIPv4 != nil {
		beforeIPv4()
	}
	if !keep {
		if err := nlAddrAdd(ifi.Index, ip, prefix); err != nil {
			return fmt.Errorf("addr add: %w", err)
		}
	}
	if gwStr != "" {
		gw := net.ParseIP(gwStr)
		if gw == nil || gw.To4() == nil {
			return fmt.Errorf("bad gw %q", gwStr)
		}
		if err := nlRouteDefault(ifi.Index, gw); err != nil {
			return fmt.Errorf("route: %w", err)
		}
	}
	return nil
}

// ipv4Prefixes lists the IPv4 addresses the interface holds.
func ipv4Prefixes(ifi *net.Interface) ([]netip.Prefix, error) {
	addrs, err := ifi.Addrs()
	if err != nil {
		return nil, err
	}
	var out []netip.Prefix
	for _, a := range addrs {
		n, ok := a.(*net.IPNet)
		if !ok || n.IP.To4() == nil {
			continue
		}
		ones, _ := n.Mask.Size()
		out = append(out, netip.PrefixFrom(netip.AddrFrom4([4]byte(n.IP.To4())), ones))
	}
	return out, nil
}

// The settle wait is bounded so a link that never reports up does not hold the
// guest.
var (
	linkSettleTimeout = 1500 * time.Millisecond
	linkSettleStep    = 25 * time.Millisecond
	nlHasLinkLocal6   = hasLinkLocal6
)

// linkSettled reports whether iface is operationally up (IFF_RUNNING: operstate up,
// or unknown for a driver without carrier reporting) and, when it has IPv6, already
// holds its link-local address (the kernel adds that when the carrier returns after
// a bounce). Netlink, not /sys or /proc/net: those show the network namespace of
// whoever mounted or opened them. host-agent setGuestMACScript waits for the same.
func linkSettled(iface string) bool {
	ifi, err := nlInterfaceByName(iface)
	if err != nil || ifi.Flags&net.FlagRunning == 0 {
		return false
	}
	d, err := os.ReadFile(ipv6ConfDir + "/" + iface + "/disable_ipv6")
	if err != nil || strings.TrimSpace(string(d)) == "1" {
		return true // no IPv6 on this link: no link-local address will come
	}
	return nlHasLinkLocal6(ifi.Index)
}

// hasLinkLocal6 reports whether interface index holds an IPv6 link-local address.
// A kernel without IPv6 answers no table: nothing will come, so it reports true.
func hasLinkLocal6(index int) bool {
	tab, err := syscall.NetlinkRIB(syscall.RTM_GETADDR, syscall.AF_INET6)
	if err != nil {
		return true
	}
	msgs, err := syscall.ParseNetlinkMessage(tab)
	if err != nil {
		return false
	}
	for _, m := range msgs {
		if m.Header.Type != syscall.RTM_NEWADDR || len(m.Data) < 8 {
			continue
		}
		// Not while tentative (IFA_F_TENTATIVE, in the ifaddrmsg flags): an image
		// with DAD on would flip that flag after the wait (the 12-04 change).
		if m.Data[0] == syscall.AF_INET6 && m.Data[3] == syscall.RT_SCOPE_LINK && m.Data[2]&ifaFTentative == 0 &&
			binary.LittleEndian.Uint32(m.Data[4:8]) == uint32(index) {
			return true
		}
	}
	return false
}

// SIOCETHTOOL with ETHTOOL_GLINK (linux/sockios.h, linux/ethtool.h).
const (
	siocEthtool  = 0x8946
	ethtoolGLink = 0x0000000a
)

// ifreqData is struct ifreq with ifr_data set: the pointer stays an
// unsafe.Pointer so the runtime keeps it valid if the stack moves.
type ifreqData struct {
	name [16]byte
	data unsafe.Pointer
	_    [16]byte
}

// linkSync asks the kernel for iface's link state the way `ethtool` does
// (ETHTOOL_GLINK). Answering it, the kernel processes the device's pending
// link-watch event on the spot (ethtool_op_get_link -> linkwatch_sync_dev).
//
// Why a MAC restamp needs it: the guest's virtio-net drops the carrier when the
// link goes down and raises it when it comes up. When the down's event has
// already been processed (operstate down), the up's is not urgent any more (the
// qdisc is already active), and link-watch defers it to 1 s after the previous
// one: until then the interface is not RUNNING and the kernel has not added its
// IPv6 link-local address, so waitLinkSettled waited about 1 s. Measured on the
// fleet's guest kernel (6.8.0-88, Dev 2026-12-10, a bounce by SIOCSIFFLAGS as
// ifSetMAC/ifUp make it): 1019-1025 ms to operstate up in 4 of 6 bounces, 1 ms
// in 3 of 3 with ETHTOOL_GLINK after the up. On Prod the host's wait for the same
// thing was 34-40 x 25 ms in 55-95% of the restores of some images.
// Best effort: a driver without get_link answers EOPNOTSUPP and nothing changes.
func linkSync(name string) error {
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_DGRAM, 0)
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
	ev := [2]uint32{ethtoolGLink, 0} // struct ethtool_value {cmd, data}
	var ifr ifreqData
	copy(ifr.name[:], name)
	ifr.data = unsafe.Pointer(&ev)
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), siocEthtool, uintptr(unsafe.Pointer(&ifr))); e != 0 {
		return e
	}
	return nil
}

// waitLinkSettled polls linkSettled until it holds or linkSettleTimeout passes.
// Before each look it asks for the link state (linkSync), which settles a link the
// kernel's link-watch has deferred at once instead of about 1 s later.
func waitLinkSettled(iface string) bool {
	deadline := time.Now().Add(linkSettleTimeout)
	for nlLinkSync(iface); !linkSettled(iface); nlLinkSync(iface) {
		if time.Now().After(deadline) {
			log.Printf("[netconf] %s not settled after %v (operstate up and an IPv6 link-local address): going on", iface, linkSettleTimeout)
			return false
		}
		time.Sleep(linkSettleStep)
	}
	return true
}

// ── IPv6 ────────────────────────────────────────────────────────────
//
// The host derives a guest's IPv6 address from its IPv4 one, inside a private
// /64 it masquerades to its own address (host-agent guestip6.go). It arrives as
// pt_ip6=/pt_gw6= on a cold boot's command line and as ip6/gateway6 (or
// clear_ip6) on reconfigure_net. IPv6 is strictly second: it is applied after
// IPv4, and a failure here is logged and never fails the IPv4 path.

const (
	ifaFNodad     = 0x02 // IFA_F_NODAD: the host guarantees the address is unique
	ifaFTentative = 0x40 // IFA_F_TENTATIVE: duplicate address detection has not finished
)

// parseIP6Config validates the host's IPv6 pair. ok is false (and nothing is
// applied) unless both are real IPv6 values and the gateway is on-link.
func parseIP6Config(cidr, gw string) (netip.Prefix, netip.Addr, bool) {
	p, err := netip.ParsePrefix(strings.TrimSpace(cidr))
	if err != nil || !p.Addr().Is6() || p.Addr().Is4In6() || p.Bits() < 8 || p.Bits() > 128 {
		return netip.Prefix{}, netip.Addr{}, false
	}
	g, err := netip.ParseAddr(strings.TrimSpace(gw))
	if err != nil || !g.Is6() || g.Is4In6() || !p.Masked().Contains(g) || g == p.Addr() {
		return netip.Prefix{}, netip.Addr{}, false
	}
	return p, g, true
}

// globalAddrs6 lists the interface's IPv6 addresses of global scope, as the
// raw RTM_NEWADDR payloads (ifaddrmsg + attributes) so each can be echoed back
// as its own delete. Link-local addresses are never touched.
func globalAddrs6(index int) ([][]byte, []netip.Addr, error) {
	tab, err := syscall.NetlinkRIB(syscall.RTM_GETADDR, syscall.AF_INET6)
	if err != nil {
		return nil, nil, err
	}
	msgs, err := syscall.ParseNetlinkMessage(tab)
	if err != nil {
		return nil, nil, err
	}
	var raws [][]byte
	var addrs []netip.Addr
	for _, m := range msgs {
		if m.Header.Type != syscall.RTM_NEWADDR || len(m.Data) < 8 {
			continue
		}
		if m.Data[0] != syscall.AF_INET6 || m.Data[3] != syscall.RT_SCOPE_UNIVERSE {
			continue
		}
		if binary.LittleEndian.Uint32(m.Data[4:8]) != uint32(index) {
			continue
		}
		attrs, err := syscall.ParseNetlinkRouteAttr(&m)
		if err != nil {
			continue
		}
		for _, a := range attrs {
			if a.Attr.Type == syscall.IFA_ADDRESS && len(a.Value) == 16 {
				addrs = append(addrs, netip.AddrFrom16([16]byte(a.Value)))
				raws = append(raws, m.Data)
				break
			}
		}
	}
	return raws, addrs, nil
}

func delAddrRaw(raw []byte) error {
	var b nlBuilder
	b.hdr(syscall.RTM_DELADDR, syscall.NLM_F_REQUEST|syscall.NLM_F_ACK)
	b.raw(raw)
	return nlTalk(b.finish())
}

func addrAdd6(index int, p netip.Prefix) error {
	var b nlBuilder
	b.hdr(syscall.RTM_NEWADDR, syscall.NLM_F_REQUEST|syscall.NLM_F_ACK|syscall.NLM_F_CREATE|syscall.NLM_F_REPLACE)
	msg := ifaddrmsg(syscall.AF_INET6, byte(p.Bits()), syscall.RT_SCOPE_UNIVERSE, uint32(index))
	msg[2] = ifaFNodad
	b.raw(msg)
	a := p.Addr().As16()
	b.attr(syscall.IFA_LOCAL, a[:])
	b.attr(syscall.IFA_ADDRESS, a[:])
	return nlTalk(b.finish())
}

// route6Default replaces (or, with del, removes) the IPv6 default route.
func route6Default(index int, gw netip.Addr, del bool) error {
	var b nlBuilder
	if del {
		b.hdr(syscall.RTM_DELROUTE, syscall.NLM_F_REQUEST|syscall.NLM_F_ACK)
	} else {
		b.hdr(syscall.RTM_NEWROUTE, syscall.NLM_F_REQUEST|syscall.NLM_F_ACK|syscall.NLM_F_CREATE|syscall.NLM_F_REPLACE)
	}
	rt := make([]byte, 12)
	rt[0] = syscall.AF_INET6
	rt[4] = syscall.RT_TABLE_MAIN
	rt[5] = syscall.RTPROT_BOOT
	rt[6] = syscall.RT_SCOPE_UNIVERSE
	rt[7] = syscall.RTN_UNICAST
	b.raw(rt)
	if gw.IsValid() {
		g := gw.As16()
		b.attr(syscall.RTA_GATEWAY, g[:])
	}
	oif := make([]byte, 4)
	binary.LittleEndian.PutUint32(oif, uint32(index))
	b.attr(syscall.RTA_OIF, oif)
	return nlTalk(b.finish())
}

// netconf6Apply gives the interface exactly one global IPv6 address, cidr,
// and a default route via gw. Any other global address goes first: a clone
// restores holding its template's. Idempotent, so the host's retried
// reconfigure_net does not bounce a working address.
func netconf6Apply(iface, cidr, gw string) error {
	p, g, ok := parseIP6Config(cidr, gw)
	if !ok {
		return fmt.Errorf("bad ipv6 config %q via %q", cidr, gw)
	}
	ifi, err := net.InterfaceByName(iface)
	if err != nil {
		return fmt.Errorf("iface %s: %w", iface, err)
	}
	raws, addrs, err := globalAddrs6(ifi.Index)
	if err != nil {
		return fmt.Errorf("list: %w", err)
	}
	for i, a := range addrs {
		if a != p.Addr() {
			if err := delAddrRaw(raws[i]); err != nil {
				return fmt.Errorf("del %s: %w", a, err)
			}
		}
	}
	if err := addrAdd6(ifi.Index, p); err != nil {
		return fmt.Errorf("addr add: %w", err)
	}
	if err := route6Default(ifi.Index, g, false); err != nil {
		return fmt.Errorf("route: %w", err)
	}
	return nil
}

// netconf6Clear removes every global IPv6 address and the IPv6 default route:
// a clone whose host gives it no IPv6 must not keep its template's.
func netconf6Clear(iface string) error {
	ifi, err := net.InterfaceByName(iface)
	if err != nil {
		return fmt.Errorf("iface %s: %w", iface, err)
	}
	raws, addrs, err := globalAddrs6(ifi.Index)
	if err != nil {
		return fmt.Errorf("list: %w", err)
	}
	for i, a := range addrs {
		if err := delAddrRaw(raws[i]); err != nil {
			return fmt.Errorf("del %s: %w", a, err)
		}
	}
	if len(addrs) > 0 {
		// The prefix route went with the address; the default may not have.
		_ = route6Default(ifi.Index, netip.Addr{}, true)
	}
	return nil
}

// netconf6Reconfigure applies reconfigure_net's IPv6 half. An old host agent
// sends neither field, and the guest's IPv6 is then left exactly as it was.
func netconf6Reconfigure(iface string, r req) {
	switch {
	case r.IP6 != "":
		if err := netconf6Apply(iface, r.IP6, r.Gateway6); err != nil {
			log.Printf("[reconfigure_net] ipv6 %s via %s: %v", r.IP6, r.Gateway6, err)
		}
	case r.ClearIP6:
		if err := netconf6Clear(iface); err != nil {
			log.Printf("[reconfigure_net] ipv6 clear: %v", err)
		}
	}
}

// netconf6ReconfigureLive is netconf6Reconfigure for a move without a link
// bounce (netmove.go). A bounce used to remove every IPv6 address and route
// on the link; without one, a clone told to clear IPv6 also loses a default
// route its template had with no global address.
func netconf6ReconfigureLive(iface string, r req) {
	netconf6Reconfigure(iface, r)
	if r.IP6 == "" && r.ClearIP6 {
		if ifi, err := net.InterfaceByName(iface); err == nil {
			_ = route6Default(ifi.Index, netip.Addr{}, true)
		}
	}
}

// cmdlineNet is the network half of the kernel command line.
type cmdlineNet struct {
	ip, gw, ip6, gw6 string
	mask             int
}

func parseCmdlineNet(cmdline string) cmdlineNet {
	c := cmdlineNet{mask: 16}
	for _, tok := range strings.Fields(cmdline) {
		switch {
		case strings.HasPrefix(tok, "pt_ip="):
			c.ip = strings.TrimPrefix(tok, "pt_ip=")
		case strings.HasPrefix(tok, "pt_gw="):
			c.gw = strings.TrimPrefix(tok, "pt_gw=")
		case strings.HasPrefix(tok, "pt_mask="):
			fmt.Sscanf(strings.TrimPrefix(tok, "pt_mask="), "%d", &c.mask)
		case strings.HasPrefix(tok, "pt_ip6="):
			c.ip6 = strings.TrimPrefix(tok, "pt_ip6=")
		case strings.HasPrefix(tok, "pt_gw6="):
			c.gw6 = strings.TrimPrefix(tok, "pt_gw6=")
		}
	}
	return c
}

// bootNetconf applies the kernel-cmdline network config (pt_ip / pt_mask /
// pt_gw) at agent startup when eth0 has no IPv4 yet. pt-init tries the
// same with `ip`/pt-ip/python — on images that ship none of those, THIS is
// what brings the network up. Idempotent: skips when an address exists.
//
// IPv6 (pt_ip6 / pt_gw6) is applied here only, natively, after IPv4 and
// whether or not pt-init configured IPv4: no image tool is involved.
func bootNetconf() {
	raw, err := os.ReadFile("/proc/cmdline")
	if err != nil {
		return
	}
	c := parseCmdlineNet(string(raw))
	if c.ip == "" {
		return // not a pt cold boot (e.g. memory-restored fork) — nothing to do
	}
	bootNetconf4(c)
	if c.ip6 == "" {
		return
	}
	// Only for the guest this command line describes. pt-init respawns a dead
	// agent, and in a clone /proc/cmdline is still its TEMPLATE's: re-applying
	// that address would replace the clone's own, which reconfigure_net set.
	if !hasIPv4("eth0", c.ip) {
		fmt.Fprintf(os.Stderr, "[invm-agent] boot ipv6 skipped: eth0 is not %s (a clone; reconfigure_net owns its address)\n", c.ip)
		return
	}
	if err := netconf6Apply("eth0", c.ip6, c.gw6); err != nil {
		fmt.Fprintf(os.Stderr, "[invm-agent] boot ipv6 netconf failed: %v\n", err)
	} else {
		fmt.Fprintf(os.Stderr, "[invm-agent] boot ipv6 applied natively: eth0 %s gw %s\n", c.ip6, c.gw6)
	}
}

// hasIPv4 reports whether iface currently holds the IPv4 address ip.
func hasIPv4(iface, ip string) bool {
	want := net.ParseIP(ip)
	ifi, err := net.InterfaceByName(iface)
	if err != nil || want == nil {
		return false
	}
	addrs, _ := ifi.Addrs()
	for _, a := range addrs {
		if ipn, ok := a.(*net.IPNet); ok && ipn.IP.Equal(want) {
			return true
		}
	}
	return false
}

func bootNetconf4(c cmdlineNet) {
	if ifi, err := net.InterfaceByName("eth0"); err == nil {
		if addrs, _ := ifi.Addrs(); len(addrs) > 0 {
			for _, a := range addrs {
				if ipn, ok := a.(*net.IPNet); ok && ipn.IP.To4() != nil {
					return // IPv4 already configured (pt-init's tools worked)
				}
			}
		}
	}
	if err := netconfApply("eth0", c.ip, c.mask, c.gw, "", nil); err != nil {
		fmt.Fprintf(os.Stderr, "[invm-agent] boot netconf failed: %v\n", err)
	} else {
		fmt.Fprintf(os.Stderr, "[invm-agent] boot netconf applied natively: eth0 %s/%d gw %s\n", c.ip, c.mask, c.gw)
	}
}
