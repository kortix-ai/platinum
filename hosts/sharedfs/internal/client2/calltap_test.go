package client2

import (
	"sync/atomic"
	"syscall"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// callTap stands between a client and its calls to metad. It is there before the
// client starts, and a test may change what it does while the client runs.
type callTap struct {
	call  atomic.Pointer[callHook]
	callL atomic.Pointer[callLHook]
}

type (
	callHook  = func(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno)
	callLHook = func(q wire2.ReqL, send func(wire2.ReqL) (*wire2.RespL, syscall.Errno)) (*wire2.RespL, syscall.Errno)
)

func newCallTap(c *Client) *callTap {
	p := &callTap{}
	c.testCall = func(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
		if f := p.call.Load(); f != nil {
			return (*f)(q, send)
		}
		return send()
	}
	c.testCallL = func(q wire2.ReqL, send func(wire2.ReqL) (*wire2.RespL, syscall.Errno)) (*wire2.RespL, syscall.Errno) {
		if f := p.callL.Load(); f != nil {
			return (*f)(q, send)
		}
		return send(q)
	}
	return p
}

func (p *callTap) onCall(f callHook)   { p.call.Store(&f) }
func (p *callTap) onCallL(f callLHook) { p.callL.Store(&f) }

// tapped is another client of r's service, without leases, with a tap.
func tapped(t *testing.T, r *Client, id string) (*Client, *callTap) {
	t.Helper()
	var p *callTap
	c := mkLeases(t, r, id, false, func(c *Client) { p = newCallTap(c) })
	return c, p
}
