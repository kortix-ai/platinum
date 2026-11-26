package hostd

import (
	"net"
	"sync"
	"testing"
	"time"
)

// A guest that stops reading, made deterministic: hostd's side of the
// connection accepts no bytes while stalled (hostd's writer for that guest
// blocks in Write, as it does once the socket buffers are full). A real
// socket with a small receive buffer is not a stuck guest on Linux: the
// sending side's buffer auto-tunes up to net.ipv4.tcp_wmem's max (4 MiB+),
// so a test's few hundred KB of events were all accepted by the kernel and
// hostd never saw the guest lag (the slow guest "got no FResync").

type stallListener struct {
	net.Listener
	accepted chan *stallConn
}

func newStallListener(ln net.Listener) *stallListener {
	return &stallListener{Listener: ln, accepted: make(chan *stallConn, 1024)}
}

func (l *stallListener) Accept() (net.Conn, error) {
	nc, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	c := &stallConn{Conn: nc, closed: make(chan struct{})}
	select {
	case l.accepted <- c:
	default:
	}
	return c, nil
}

// next: the connection hostd accepted for the guest dialed last.
func (l *stallListener) next(t *testing.T) *stallConn {
	t.Helper()
	select {
	case c := <-l.accepted:
		return c
	case <-time.After(5 * time.Second):
		t.Fatal("no connection accepted")
		return nil
	}
}

// drain forgets connections accepted so far.
func (l *stallListener) drain() {
	for {
		select {
		case <-l.accepted:
		default:
			return
		}
	}
}

type stallConn struct {
	net.Conn
	mu      sync.Mutex
	gate    chan struct{} // non-nil: stalled until closed
	blocked chan struct{} // closed when a Write first blocks on the gate
	once    sync.Once
	closed  chan struct{}
}

func (c *stallConn) stall() {
	c.mu.Lock()
	c.gate, c.blocked = make(chan struct{}), make(chan struct{})
	c.mu.Unlock()
}

func (c *stallConn) release() {
	c.mu.Lock()
	if c.gate != nil {
		close(c.gate)
		c.gate = nil
	}
	c.mu.Unlock()
}

// waitBlocked: hostd's writer for this guest is stuck in Write.
func (c *stallConn) waitBlocked(t *testing.T) {
	t.Helper()
	c.mu.Lock()
	b := c.blocked
	c.mu.Unlock()
	select {
	case <-b:
	case <-time.After(10 * time.Second):
		t.Fatal("hostd never wrote to the stalled guest")
	}
}

func (c *stallConn) Write(p []byte) (int, error) {
	c.mu.Lock()
	g, b := c.gate, c.blocked
	if g != nil {
		select {
		case <-b:
		default:
			close(b)
		}
	}
	c.mu.Unlock()
	if g != nil {
		select {
		case <-g:
		case <-c.closed:
			return 0, net.ErrClosed
		}
	}
	return c.Conn.Write(p)
}

func (c *stallConn) Close() error {
	c.once.Do(func() { close(c.closed) })
	return c.Conn.Close()
}
