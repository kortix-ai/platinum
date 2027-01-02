package client2

import (
	"sync/atomic"
	"syscall"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// callTap stands between a client and its metadata calls. It is there before the
// client starts, and a test may change what it does while the client runs.
type callTap struct {
	call atomic.Pointer[callHook]
}

type callHook = func(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno)

func newCallTap(c *Client) *callTap {
	p := &callTap{}
	c.testCall = func(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
		if f := p.call.Load(); f != nil {
			return (*f)(q, send)
		}
		return send()
	}
	return p
}

func (p *callTap) onCall(f callHook) { p.call.Store(&f) }
