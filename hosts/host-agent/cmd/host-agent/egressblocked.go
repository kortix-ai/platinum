package main

// Blocked connections: what each sandbox's egress policy refused, for
// GET /v1/sandboxes/:id/network/blocked.
//
// Three refusers feed one bounded log per sandbox (egresspolicy.BlockedLog,
// 200 aggregated entries, least recently seen evicted):
//
//   - the egress proxy, by the name the guest asked for (SNI or Host) and port
//     (proxyLog's refusal events, egressproxy.go);
//   - the host resolver, by the name a query asked for (egressdns.go);
//   - the per-sandbox nftables chain, by destination address, port and
//     protocol. Each deny drop is preceded by a `limit rate 10/second burst 20
//     log group 4210` rule (egresspolicy.DropLogRule), so the kernel copies at
//     most 10 dropped packets a second per rule to this agent over NFLOG and a
//     flood cannot cost the host more than that. Only the first 128 bytes of a
//     packet are copied, and only its addresses, protocol and destination port
//     are read.
//
// Nothing here ever holds a URL path, a query string, a header or a body.
//
// The log lives in this process's memory, for the sandbox's current run on
// this host: a start, a stop, a migration or an agent restart begins it empty.
// When NFLOG cannot be bound (no nfnetlink_log), the chains carry no log rule
// and the firewall rows are simply absent; enforcement does not depend on it.

import (
	"encoding/binary"
	"errors"
	"log"
	"net"
	"net/netip"
	"os"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
	"github.com/mdlayher/netlink"
	"golang.org/x/sys/unix"
)

var blockedLogs = struct {
	sync.Mutex
	m map[string]*egresspolicy.BlockedLog
}{m: map[string]*egresspolicy.BlockedLog{}}

// recordBlocked counts one refusal for a sandbox. The map holds a log only for
// a sandbox that had a refusal; it is pruned to the running VMs when it grows
// past them, so a host's memory for it is bounded by its sandboxes.
func recordBlocked(sandboxID, dest string, port int, proto, via string) {
	if sandboxID == "" || dest == "" {
		return
	}
	blockedLogs.Lock()
	l := blockedLogs.m[sandboxID]
	n := len(blockedLogs.m)
	blockedLogs.Unlock()
	if l == nil {
		if n > blockedLogSlack {
			pruneBlockedLogs()
		}
		blockedLogs.Lock()
		if l = blockedLogs.m[sandboxID]; l == nil {
			l = egresspolicy.NewBlockedLog()
			blockedLogs.m[sandboxID] = l
		}
		blockedLogs.Unlock()
	}
	l.Record(dest, port, proto, via, time.Now())
}

// blockedLogSlack is how many logs may exist before the next new one prunes
// those of sandboxes no longer running here.
const blockedLogSlack = 256

func pruneBlockedLogs() {
	vmsMu.Lock()
	live := make(map[string]bool, len(vms))
	for id := range vms {
		live[id] = true
	}
	vmsMu.Unlock()
	blockedLogs.Lock()
	for id := range blockedLogs.m {
		if !live[id] {
			delete(blockedLogs.m, id)
		}
	}
	blockedLogs.Unlock()
}

// forgetBlocked starts a sandbox's log over: its TAP is being (re)created.
func forgetBlocked(sandboxID string) {
	blockedLogs.Lock()
	delete(blockedLogs.m, sandboxID)
	blockedLogs.Unlock()
}

// blockedReport is the sandbox.egress_blocked command's result.
func blockedReport(sandboxID string) (map[string]any, error) {
	vmsMu.Lock()
	_, running := vms[sandboxID]
	vmsMu.Unlock()
	if !running {
		return nil, errors.New("sandbox " + sandboxID + " not running on this host")
	}
	blockedLogs.Lock()
	l := blockedLogs.m[sandboxID]
	blockedLogs.Unlock()
	entries, evicted := []egresspolicy.BlockedEntry{}, uint64(0)
	if l != nil {
		entries, evicted = l.Snapshot()
	}
	return map[string]any{
		"ok": true, "capacity": egresspolicy.BlockedCapacity, "evicted": evicted,
		"firewall": dropLogBound.Load(), "entries": entries,
	}, nil
}

// ── NFLOG ───────────────────────────────────────────────────────────────────

// Constants from linux/netfilter/nfnetlink_log.h and nfnetlink.h.
const (
	nfnlSubsysULOG    = 4
	nfulnlMsgPacket   = 0
	nfulnlMsgConfig   = 1
	nfulaCfgCmd       = 1
	nfulaCfgMode      = 2
	nfulnlCfgCmdBind  = 1
	nfulnlCopyPacket  = 2
	nfulaPayload      = 9
	nfulaPrefix       = 10
	dropLogCopyRange  = 128
	netlinkAttrTypeMk = 0x3fff
)

var (
	dropLogOnce  sync.Once
	dropLogBound atomic.Bool
)

// dropLogPrefix is the log prefix a sandbox chain's drop rules carry, or ""
// (no log rule) when this agent holds no NFLOG listener.
func dropLogPrefix(chain string) string {
	dropLogOnce.Do(startDropLog)
	if !dropLogBound.Load() {
		return ""
	}
	return chain
}

func startDropLog() {
	c, err := bindDropLog(egresspolicy.DropLogGroup)
	if err != nil {
		log.Printf("[host-agent] blocked log: NFLOG group %d unavailable (%v); firewall drops are enforced but not recorded", egresspolicy.DropLogGroup, err)
		return
	}
	dropLogBound.Store(true)
	go func() {
		defer guard("dropLogLoop")
		readDropLog(c, recordDropFromChain)
	}()
}

// bindDropLog opens a netfilter netlink socket bound to one NFLOG group,
// copying the first dropLogCopyRange bytes of each packet.
func bindDropLog(group uint16) (*netlink.Conn, error) {
	c, err := netlink.Dial(unix.NETLINK_NETFILTER, nil)
	if err != nil {
		return nil, err
	}
	_ = c.SetReadBuffer(1 << 20)
	ae := netlink.NewAttributeEncoder()
	ae.ByteOrder = binary.BigEndian
	ae.Bytes(nfulaCfgCmd, []byte{nfulnlCfgCmdBind})
	mode := make([]byte, 6)
	binary.BigEndian.PutUint32(mode, dropLogCopyRange)
	mode[4] = nfulnlCopyPacket
	ae.Bytes(nfulaCfgMode, mode)
	attrs, err := ae.Encode()
	if err != nil {
		c.Close()
		return nil, err
	}
	hdr := []byte{unix.AF_UNSPEC, 0, byte(group >> 8), byte(group)}
	_, err = c.Execute(netlink.Message{
		Header: netlink.Header{
			Type:  netlink.HeaderType(nfnlSubsysULOG<<8 | nfulnlMsgConfig),
			Flags: netlink.Request | netlink.Acknowledge,
		},
		Data: append(hdr, attrs...),
	})
	if err != nil {
		c.Close()
		return nil, err
	}
	return c, nil
}

// readDropLog delivers every logged packet to fn until the socket closes.
// A full socket buffer (ENOBUFS) loses packets, never blocks the kernel.
func readDropLog(c *netlink.Conn, fn func(prefix string, d droppedPacket)) {
	for {
		msgs, err := c.Receive()
		if err != nil {
			if errors.Is(err, syscall.ENOBUFS) {
				continue
			}
			if errors.Is(err, os.ErrClosed) || errors.Is(err, net.ErrClosed) || errors.Is(err, unix.EBADF) {
				return
			}
			log.Printf("[host-agent] blocked log: NFLOG receive: %v", err)
			time.Sleep(time.Second)
			continue
		}
		for _, m := range msgs {
			if prefix, d, ok := parseDropLogMessage(m); ok {
				fn(prefix, d)
			}
		}
	}
}

// droppedPacket is what is kept of one logged packet.
type droppedPacket struct {
	dst   netip.Addr
	port  int
	proto string
}

func parseDropLogMessage(m netlink.Message) (string, droppedPacket, bool) {
	if m.Header.Type != netlink.HeaderType(nfnlSubsysULOG<<8|nfulnlMsgPacket) || len(m.Data) < 4 {
		return "", droppedPacket{}, false
	}
	ad, err := netlink.NewAttributeDecoder(m.Data[4:])
	if err != nil {
		return "", droppedPacket{}, false
	}
	ad.ByteOrder = binary.BigEndian
	var prefix string
	var payload []byte
	for ad.Next() {
		switch ad.Type() & netlinkAttrTypeMk {
		case nfulaPrefix:
			prefix = ad.String()
		case nfulaPayload:
			payload = ad.Bytes()
		}
	}
	if ad.Err() != nil || prefix == "" {
		return "", droppedPacket{}, false
	}
	d, ok := parseDroppedPacket(payload)
	return prefix, d, ok
}

// parseDroppedPacket reads the destination address, protocol and destination
// port from an IPv4 or IPv6 packet. IPv6 extension headers are not walked: a
// packet with one is recorded with protocol "other" and port 0.
func parseDroppedPacket(p []byte) (droppedPacket, bool) {
	if len(p) < 1 {
		return droppedPacket{}, false
	}
	var d droppedPacket
	var proto byte
	var l4 []byte
	switch p[0] >> 4 {
	case 4:
		ihl := int(p[0]&0x0f) * 4
		if len(p) < 20 || ihl < 20 {
			return droppedPacket{}, false
		}
		d.dst = netip.AddrFrom4([4]byte(p[16:20]))
		proto = p[9]
		if len(p) >= ihl {
			l4 = p[ihl:]
		}
	case 6:
		if len(p) < 40 {
			return droppedPacket{}, false
		}
		d.dst = netip.AddrFrom16([16]byte(p[24:40]))
		proto = p[6]
		l4 = p[40:]
	default:
		return droppedPacket{}, false
	}
	switch proto {
	case 6:
		d.proto = "tcp"
	case 17:
		d.proto = "udp"
	case 1:
		d.proto = "icmp"
	case 58:
		d.proto = "icmpv6"
	default:
		d.proto = "other"
	}
	if (proto == 6 || proto == 17) && len(l4) >= 4 {
		d.port = int(binary.BigEndian.Uint16(l4[2:4]))
	}
	return d, true
}

// recordDropFromChain maps a log prefix (the sandbox's chain name) to the
// sandbox whose TAP that chain belongs to.
func recordDropFromChain(prefix string, d droppedPacket) {
	vmsMu.Lock()
	var sandboxID string
	for id, v := range vms {
		if v != nil && v.tapName != "" && egressChainName(v.tapName) == prefix {
			sandboxID = id
			break
		}
	}
	vmsMu.Unlock()
	recordBlocked(sandboxID, d.dst.String(), d.port, d.proto, egresspolicy.ViaFirewall)
}
