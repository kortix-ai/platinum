package main

import (
	"net"
	"sync"
	"time"
)

// guestConn is every connection the agent opens to a guest (dialGuestVsock).
//
// The dial clears its own handshake deadline once the guest answers CONNECT,
// and readJSON bounds every read, but nothing bounded a WRITE: an RPC frame
// written to a guest that stopped reading (a hung guest, a frozen agent, a full
// vsock buffer) blocked its caller for good, and with it whatever the caller
// held (a stop, a commit's freeze, a heartbeat probe). writeJSON now gives each
// frame a deadline of its own when the caller set none, and leaves the
// connection as it found it, so a caller that streams after the frame (an
// upload, a PTY) keeps the deadline it chose.
type guestConn struct {
	net.Conn
	mu        sync.Mutex
	callerWDL bool // the caller set a write deadline of its own
}

func (c *guestConn) SetDeadline(t time.Time) error {
	c.mu.Lock()
	c.callerWDL = !t.IsZero()
	c.mu.Unlock()
	return c.Conn.SetDeadline(t)
}

func (c *guestConn) SetWriteDeadline(t time.Time) error {
	c.mu.Lock()
	c.callerWDL = !t.IsZero()
	c.mu.Unlock()
	return c.Conn.SetWriteDeadline(t)
}

// CloseWrite half-closes like the unix conn under it (relays use it).
func (c *guestConn) CloseWrite() error {
	if cw, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return nil
}

// guestFrameWriteBase and guestFrameWriteRate bound one RPC frame's write:
// the base plus the frame's size at the rate (a frame carries at most a few
// MB of inline file data).
var (
	guestFrameWriteBase = 15 * time.Second
	guestFrameWriteRate = 1 << 20 // bytes per second
)

func guestFrameWriteDeadline(n int) time.Duration {
	return guestFrameWriteBase + time.Duration(n/guestFrameWriteRate)*time.Second
}

// boundFrameWrite applies the per-frame write deadline to c when it is a guest
// connection whose caller set none, and returns what undoes it.
func boundFrameWrite(c net.Conn, n int) (undo func()) {
	gc, ok := c.(*guestConn)
	if !ok {
		return func() {}
	}
	gc.mu.Lock()
	own := gc.callerWDL
	gc.mu.Unlock()
	if own {
		return func() {}
	}
	_ = gc.Conn.SetWriteDeadline(time.Now().Add(guestFrameWriteDeadline(n)))
	return func() { _ = gc.Conn.SetWriteDeadline(time.Time{}) }
}
