package sfstls

import (
	"bufio"
	"crypto/tls"
	"errors"
	"io"
	"log"
	"net"
	"sync"
	"sync/atomic"
	"time"
)

// SniffTimeout: how long an accepted connection has to send its first byte.
// Every protocol here is client-first; a reachability probe (the host
// agent's, the control plane's) connects and hangs up without one.
var SniffTimeout = 10 * time.Second

// recordHandshake is the first byte of a TLS ClientHello record. A wire2
// frame starts with its length's high byte (at most 0x10: MaxFrame is 256
// MiB) and an HTTP request with a method's letter, so neither can be it.
const recordHandshake = 0x16

// Stats counts one listener's connections (metad /stats → tls).
type Stats struct {
	TLS             atomic.Int64 // TLS connections served (handshake done)
	Plain           atomic.Int64 // plaintext connections served (prefer)
	PlainRefused    atomic.Int64 // plaintext connections refused (require)
	HandshakeFailed atomic.Int64 // TLS handshakes that failed or timed out
	Probes          atomic.Int64 // closed or silent before a first byte
	PlainLive       atomic.Int64 // plaintext connections open now
	TLSLive         atomic.Int64 // TLS connections open now
}

// Out is the /stats form.
func (s *Stats) Out() map[string]int64 {
	if s == nil {
		return nil
	}
	return map[string]int64{"tls": s.TLS.Load(), "plain": s.Plain.Load(), "plain_refused": s.PlainRefused.Load(),
		"handshake_failed": s.HandshakeFailed.Load(), "probes": s.Probes.Load(),
		"plain_live": s.PlainLive.Load(), "tls_live": s.TLSLive.Load()}
}

// Options of Listen.
type Options struct {
	Mode   Mode
	Config *tls.Config // the server config (LoadServer); required unless Off
	Name   string      // the port's name in logs ("ops", "http", "files")
	Stats  *Stats      // nil: not counted
	// Refuse, when set, writes a short plaintext reason to a refused
	// plaintext connection before it is closed (the protocol's error form),
	// within a 2 s write deadline. Nothing it writes is data.
	Refuse func(net.Conn)
}

// Listen wraps ln. Off returns ln itself: plaintext, byte for byte as
// before. Prefer and Require tell each connection apart by its first byte
// in a goroutine of its own (a slow or silent peer holds up no other
// accept) and hand Accept TLS connections whose handshake is done and,
// under Prefer, plaintext ones.
func Listen(ln net.Listener, o Options) net.Listener {
	if o.Mode == Off {
		return ln
	}
	if o.Config == nil {
		panic("sfstls.Listen: TLS mode without a server config")
	}
	if o.Stats == nil {
		o.Stats = &Stats{}
	}
	l := &listener{Listener: ln, o: o, ch: make(chan net.Conn), done: make(chan struct{})}
	go l.loop()
	return l
}

type listener struct {
	net.Listener
	o    Options
	ch   chan net.Conn
	done chan struct{}
	once sync.Once
	err  error // why the inner listener stopped (set before done closes)

	logMu    sync.Mutex
	loggedAt map[string]time.Time // "<kind> <ip>" -> last log line (rate limit)
}

func (l *listener) loop() {
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			var ne net.Error
			if errors.As(err, &ne) && ne.Timeout() {
				continue
			}
			select {
			case <-l.done:
				return
			default:
			}
			if errors.Is(err, net.ErrClosed) {
				l.stop(err)
				return
			}
			// EMFILE and the like: as net/http does, wait and accept again
			time.Sleep(50 * time.Millisecond)
			continue
		}
		go l.sniff(c)
	}
}

func (l *listener) stop(err error) {
	l.once.Do(func() {
		l.err = err
		close(l.done)
	})
}

func (l *listener) Accept() (net.Conn, error) {
	select {
	case c := <-l.ch:
		return c, nil
	case <-l.done:
		if l.err != nil {
			return nil, l.err
		}
		return nil, net.ErrClosed
	}
}

func (l *listener) Close() error {
	l.stop(net.ErrClosed)
	return l.Listener.Close()
}

func (l *listener) deliver(c net.Conn) {
	select {
	case l.ch <- c:
	case <-l.done:
		c.Close()
	}
}

func (l *listener) sniff(c net.Conn) {
	c.SetReadDeadline(time.Now().Add(SniffTimeout))
	br := bufio.NewReaderSize(c, 16)
	first, err := br.Peek(1)
	if err != nil {
		l.o.Stats.Probes.Add(1)
		c.Close()
		return
	}
	fc := &firstByte{Conn: c, br: br}
	if first[0] == recordHandshake {
		tc := tls.Server(fc, l.o.Config)
		c.SetDeadline(time.Now().Add(HandshakeTimeout))
		if err := tc.Handshake(); err != nil {
			l.o.Stats.HandshakeFailed.Add(1)
			l.logf("handshake_failed", c, "TLS handshake failed: %v", err)
			c.Close()
			return
		}
		c.SetDeadline(time.Time{})
		l.o.Stats.TLS.Add(1)
		l.o.Stats.TLSLive.Add(1)
		l.deliver(&countedTLS{Conn: tc, raw: c, live: &l.o.Stats.TLSLive})
		return
	}
	c.SetReadDeadline(time.Time{})
	if l.o.Mode == Require {
		l.o.Stats.PlainRefused.Add(1)
		l.logf("plain_refused", c, "PLAINTEXT connection REFUSED (-tls require): the client has no -tls-pins")
		if l.o.Refuse != nil {
			c.SetWriteDeadline(time.Now().Add(2 * time.Second))
			l.o.Refuse(c)
			linger(c)
		}
		c.Close()
		return
	}
	l.o.Stats.Plain.Add(1)
	l.o.Stats.PlainLive.Add(1)
	l.logf("plain", c, "PLAINTEXT connection served (-tls prefer): the client has no -tls-pins")
	l.deliver(&countedPlain{firstByte: fc, live: &l.o.Stats.PlainLive})
}

// linger lets a refused client read the reason: closing a socket with
// unread input resets it, and the reset can discard the reason before the
// client reads it. So the write side is shut and what the client sent is
// read and dropped, for at most a second and 64 KiB.
func linger(c net.Conn) {
	if cw, ok := c.(interface{ CloseWrite() error }); ok {
		cw.CloseWrite()
	}
	c.SetReadDeadline(time.Now().Add(time.Second))
	io.Copy(io.Discard, io.LimitReader(c, 64<<10))
}

// logf: at most one line a minute per kind and source address.
func (l *listener) logf(kind string, c net.Conn, format string, args ...any) {
	ip, _, _ := net.SplitHostPort(c.RemoteAddr().String())
	k := kind + " " + ip
	now := time.Now()
	l.logMu.Lock()
	if l.loggedAt == nil || len(l.loggedAt) > 4096 {
		l.loggedAt = map[string]time.Time{}
	}
	last, seen := l.loggedAt[k]
	if seen && now.Sub(last) < time.Minute {
		l.logMu.Unlock()
		return
	}
	l.loggedAt[k] = now
	l.logMu.Unlock()
	args = append([]any{l.o.Name, c.RemoteAddr()}, args...)
	log.Printf("sharedfs tls %s from %s: "+format, args...)
}

// countedPlain and countedTLS keep the live gauges: each decrements once,
// at its first Close.
type countedPlain struct {
	*firstByte
	live   *atomic.Int64
	closed atomic.Bool
}

func (c *countedPlain) Close() error {
	if !c.closed.Swap(true) {
		c.live.Add(-1)
	}
	return c.firstByte.Close()
}

// countedTLS: a TLS connection whose handshake is done. It is not a
// *tls.Conn, so net/http serves it as a plain stream (the bytes under it
// are TLS all the same) and never tries HTTP/2. Close drops the TCP
// connection as a plaintext one's does (rawTLS).
type countedTLS struct {
	*tls.Conn
	raw    net.Conn
	live   *atomic.Int64
	closed atomic.Bool
}

func (c *countedTLS) Close() error {
	if !c.closed.Swap(true) {
		c.live.Add(-1)
	}
	return c.raw.Close()
}
