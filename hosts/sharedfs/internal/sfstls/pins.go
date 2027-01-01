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
	n       int     // certificates in cfg
	stat    fileKey // the file the set came from
	checked time.Time
	bad     string // the last problem logged
}

// OpenPins reads a pins file: PEM certificates only, each for ServerName
// and CA:TRUE, in a file owned by root or this user that nobody else may
// write (a writable pins file is a man in the middle). Replace it
// atomically (write a temporary file, then mv): a reader that catches a
// half-written file refuses it and keeps the last good set.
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

// fileKey: what tells a pins file changed: its inode, size, mtime, and
// mode and owner (a chmod or chown that makes a refused file acceptable
// again).
type fileKey [5]int64

func keyOf(fi os.FileInfo) fileKey {
	k := fileKey{0, fi.Size(), fi.ModTime().UnixNano(), int64(fi.Mode()), -1}
	if s, ok := fi.Sys().(*syscall.Stat_t); ok {
		k[0], k[4] = int64(s.Ino), int64(s.Uid)
	}
	return k
}

func statKey(file string) (fileKey, error) {
	fi, err := os.Stat(file)
	if err != nil {
		return fileKey{}, err
	}
	return keyOf(fi), nil
}

type loaded struct {
	cfg *tls.Config
	n   int
}

func loadPinsFile(file string) (loaded, fileKey, error) {
	f, err := os.Open(file)
	if err != nil {
		return loaded{}, fileKey{}, err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return loaded{}, fileKey{}, err
	}
	// the key of the bytes read here (the fd's), not of a later stat: a
	// file replaced meanwhile is seen as changed at the next check
	key := keyOf(fi)
	if fi.Mode().Perm()&0o022 != 0 {
		return loaded{}, key, fmt.Errorf("writable by group or others (%v): chmod go-w", fi.Mode().Perm())
	}
	if s, ok := fi.Sys().(*syscall.Stat_t); ok && s.Uid != 0 && int(s.Uid) != os.Geteuid() {
		return loaded{}, key, fmt.Errorf("owned by uid %d, not root or this user", s.Uid)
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
		return loaded{}, key, err
	}
	return loaded{PinConfig(certs...), len(certs)}, key, nil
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
		if timeout <= 0 {
			nc.Close()
			return nil, context.DeadlineExceeded
		}
		stop := context.AfterFunc(ctx, func() { nc.SetDeadline(time.Now()) })
		c, err := p.Client(nc, timeout)
		if !stop() && err == nil { // the context ended during the handshake
			c.Close()
			return nil, ctx.Err()
		}
		return c, err
	}
}
