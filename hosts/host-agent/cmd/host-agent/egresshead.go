package main

import (
	"errors"
	"io"
)

// Message heads through the egress proxy are bounded.
//
// http.ReadRequest and http.ReadResponse read a head line by line with no size
// limit (textproto keeps growing a line until it sees "\n"), so a guest that
// streams a request line with no newline, or an allow-listed origin the tenant
// runs that does the same with a status line, grew the host agent's heap for as
// long as the 120 s idle deadline allowed, on up to 256 connections per sandbox.
// The agent has no MemoryMax, so that is a host-wide, cross-tenant DoS.
//
// headCapReader sits UNDER the bufio.Reader the parser reads from and counts
// what the parser pulls off the socket while a head is being read. Bodies are
// read with it disarmed, so they stream unbounded exactly as before. The
// bufio buffer can hold up to one read (4 KiB) of body past the head, which
// the budget absorbs.
const (
	// A request head from a guest: nginx's default ceiling is 4 x 8 KiB and Go's
	// server allows 1 MiB; 64 KiB is far past any real client.
	maxProxyRequestHead = 64 << 10
	// A response head from an origin: larger, because real responses carry long
	// Set-Cookie and CSP headers, still small enough that 256 connections cannot
	// take a host's memory.
	maxProxyResponseHead = 256 << 10
)

var errHeadTooLarge = errors.New("message head too large")

type headCapReader struct {
	r    io.Reader
	left int64 // < 0: disarmed (unbounded)
}

func newHeadCapReader(r io.Reader) *headCapReader { return &headCapReader{r: r, left: -1} }

// arm bounds the next head to n bytes read off the socket.
func (h *headCapReader) arm(n int64) { h.left = n }

// disarm lets a body stream with no bound.
func (h *headCapReader) disarm() { h.left = -1 }

func (h *headCapReader) Read(p []byte) (int, error) {
	if h.left < 0 {
		return h.r.Read(p)
	}
	if h.left == 0 {
		return 0, errHeadTooLarge
	}
	if int64(len(p)) > h.left {
		p = p[:h.left]
	}
	n, err := h.r.Read(p)
	h.left -= int64(n)
	return n, err
}
