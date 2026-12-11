package client2

import (
	"net"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// lastDataRecv: when the kernel last took data from metad on nc (TCP_INFO
// last_data_recv), read or not, at the latest its clock allows (it counts
// jiffies: 10 ms at HZ 100); false when nc says nothing of it (closed, not
// TCP). A TLS connection answers for the TCP connection under it.
func lastDataRecv(nc net.Conn) (time.Time, bool) {
	for {
		u, ok := nc.(interface{ NetConn() net.Conn })
		if !ok {
			break
		}
		nc = u.NetConn()
	}
	sc, ok := nc.(syscall.Conn)
	if !ok {
		return time.Time{}, false
	}
	raw, err := sc.SyscallConn()
	if err != nil {
		return time.Time{}, false
	}
	var info *unix.TCPInfo
	if raw.Control(func(fd uintptr) {
		info, err = unix.GetsockoptTCPInfo(int(fd), unix.IPPROTO_TCP, unix.TCP_INFO)
	}) != nil || err != nil {
		return time.Time{}, false
	}
	now := time.Now() // after the kernel's clock read: never earlier than it
	return now.Add(min(jiffy-time.Duration(info.Last_data_recv)*time.Millisecond, 0)), true
}

const jiffy = 11 * time.Millisecond // a jiffy at HZ 100, plus the ms the kernel truncates
