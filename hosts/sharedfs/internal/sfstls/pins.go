package sfstls

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"log"
	"net"
	"os"
	"sync"
	"syscall"
	"time"
)

// PinsRecheck: how often a pins file is looked at again (stat) for a change.
var PinsRecheck = 2 * time.Second

// Pins is a client's trust in metads: a pins file, read again when it
// changes, so adding a new metad certificate (before that metad switches to
// it) or removing a compromised one reaches running clients without a
// restart. A file that becomes unreadable or invalid keeps the last good
// set (logged once per distinct problem); it never widens trust. A change
// applies to new connections; live ones keep the certificate they verified.
type Pins struct {
	file string // "" = fixed (FixedPins)

	mu      sync.Mutex
	cfg     *tls.Config
	n       int      // certificates in cfg
	stat    [3]int64 // ino, size, mtime of the file the set came from
	checked time.Time
	bad     string // the last problem logged
}

// OpenPins reads a pins file: PEM certificates only, each for ServerName
// and CA:TRUE, in a file nobody but its owner may write (a writable pins
// file is a man in the middle).
func OpenPins(file string) (*Pins, error) {
	p := &Pins{file: file}
	cfg, st, err := loadPinsFile(file)
	if err != nil {
		return nil, fmt.Errorf("tls pins %s: %w", file, err)
	}
	p.cfg, p.n, p.stat, p.checked = cfg.cfg, cfg.n, st, time.Now()
	return p, nil
}

// FixedPins trusts exactly these certificates, for good (tests; the file
// API's loopback leg, pinned to its own metad's certificate).
func FixedPins(certs ...*x509.Certificate) *Pins {
	return &Pins{cfg: PinConfig(certs...), n: len(certs)}
}

// Config is the client config for the pins as of now.
func (p *Pins) Config() *tls.Config {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.file == "" || time.Since(p.checked) < PinsRecheck {
		return p.cfg
	}
	p.checked = time.Now()
	st, err := statKey(p.file)
	if err == nil && st == p.stat {
		return p.cfg
	}
	cfg, st, err := loadPinsFile(p.file)
	if err != nil {
		if msg := err.Error(); msg != p.bad {
			p.bad = msg
			log.Printf("sharedfs tls: pins %s: %v; keeping the %d certificate(s) read before", p.file, err, p.n)
		}
		return p.cfg
	}
	log.Printf("sharedfs tls: pins %s changed: %d certificate(s) now", p.file, cfg.n)
	p.cfg, p.n, p.stat, p.bad = cfg.cfg, cfg.n, st, ""
	return p.cfg
}

func statKey(file string) ([3]int64, error) {
	st, err := os.Stat(file)
	if err != nil {
		return [3]int64{}, err
	}
	var ino int64
	if s, ok := st.Sys().(*syscall.Stat_t); ok {
		ino = int64(s.Ino)
	}
	return [3]int64{ino, st.Size(), st.ModTime().UnixNano()}, nil
}

type loaded struct {
	cfg *tls.Config
	n   int
}

func loadPinsFile(file string) (loaded, [3]int64, error) {
	f, err := os.Open(file)
	if err != nil {
		return loaded{}, [3]int64{}, err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return loaded{}, [3]int64{}, err
	}
	if fi.Mode().Perm()&0o022 != 0 {
		return loaded{}, [3]int64{}, fmt.Errorf("writable by group or others (%v): chmod go-w", fi.Mode().Perm())
	}
	b := make([]byte, 0, fi.Size())
	buf := make([]byte, 64<<10)
	for {
		n, err := f.Read(buf)
		b = append(b, buf[:n]...)
		if err != nil || len(b) > 1<<20 {
			break
		}
	}
	certs, err := ParsePins(b)
	if err != nil {
		return loaded{}, [3]int64{}, err
	}
	st, _ := statKey(file)
	return loaded{PinConfig(certs...), len(certs)}, st, nil
}

// Client runs a pinned TLS handshake over nc (Client with the pins as of
// now).
func (p *Pins) Client(nc net.Conn, timeout time.Duration) (net.Conn, error) {
	return Client(nc, p.Config(), timeout)
}

// DialTLS is an http.Transport DialTLSContext: dial's connection, then a
// pinned handshake bounded by hs (<= 0: HandshakeTimeout) and the context.
// The connection closes as a plaintext one does (rawTLS), and carries
// HTTP/1.1 only (it is not a *tls.Conn, so the transport never tries
// HTTP/2).
func (p *Pins) DialTLS(dial func(ctx context.Context, network, addr string) (net.Conn, error), hs time.Duration) func(ctx context.Context, network, addr string) (net.Conn, error) {
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		nc, err := dial(ctx, network, addr)
		if err != nil {
			return nil, err
		}
		timeout := HandshakeTimeout
		if hs > 0 {
			timeout = min(timeout, hs)
		}
		if dl, ok := ctx.Deadline(); ok {
			timeout = min(timeout, time.Until(dl))
		}
		stop := context.AfterFunc(ctx, func() { nc.SetDeadline(time.Now()) })
		defer stop()
		return p.Client(nc, timeout)
	}
}
