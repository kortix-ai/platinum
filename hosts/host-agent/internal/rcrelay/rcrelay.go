// Package rcrelay carries a runner VM's requests to the host's runner cache
// (apps/runner-cache) over the VM's vsock device instead of its NIC.
//
// Why: every guest NIC has the host's per-VM speed cap (PT_VM_NET_MBPS,
// cmd/host-agent/vm_ratelimit.go). It is there for the uplink, but it also
// throttles bytes that never leave the host: an actions/cache restore from
// the host's cache ran at the cap (63 MB/s at 500 Mb/s), where the same bytes
// over vsock moved at 600-700 MB/s. The vsock device has no limiter.
//
// How: the guest dials vsock CID 2 port Port (run-job.sh runs socat from
// <VM address>:7470 to it); Cloud Hypervisor forwards each connection to the
// host unix socket "<vsock socket>_<Port>", where a Relay serves HTTP and
// passes every request to the cache's own unix socket. The cache knows a VM
// by its guest address; over vsock there is none, so the relay, which knows
// which VM the socket belongs to, puts it in GuestIPHeader (dropping any copy
// the guest sent). The cache believes that header on its relay socket only.
package rcrelay

import (
	"context"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"sync"
	"time"
)

// Port is the vsock port a runner VM dials for the cache.
const Port = 18060

// GuestIPHeader names the VM to the cache (apps/runner-cache src/relay.ts).
const GuestIPHeader = "X-Platinum-Guest-Ip"

// MaxConns bounds one VM's open connections. The toolkit downloads with 8
// parallel ranges and uploads with up to 8 blocks; the runner keeps a few
// results calls open beside them.
const MaxConns = 64

// MaxIdleUpstream bounds the upstream connections one VM's relay keeps idle
// for reuse, in total. Each carries 2 MiB of buffers (below), so a relay's
// idle pool holds at most 16 MiB, and none once the VM is gone (Close). It
// matches the toolkit's 8 parallel ranges.
const MaxIdleUpstream = 8

// upstreamKey is the one pool key every upstream request uses. The cache is a
// single unix socket, so the guest's Host header (which the cache still sees,
// to build its blob URLs) must not split the pool into one entry per value.
const upstreamKey = "runner-cache.relay"

// Relay serves one VM's relay socket.
type Relay struct {
	ln  net.Listener
	srv *http.Server
	tr  *http.Transport
}

// Serve relays HTTP requests arriving on ln to the cache listening on the
// unix socket upstream, as the VM at guestIP. It returns at once; Close stops it.
func Serve(ln net.Listener, guestIP, upstream string) *Relay {
	tr := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", upstream)
		},
		// One pool key (upstreamKey), so these bound the whole pool: at most
		// MaxIdleUpstream idle, and never more open than the guest side may
		// hold (MaxConns), whatever Host values the guest sends.
		MaxIdleConns:        MaxIdleUpstream,
		MaxIdleConnsPerHost: MaxIdleUpstream,
		MaxConnsPerHost:     MaxConns,
		IdleConnTimeout:     90 * time.Second,
		DisableCompression:  true,
		// Large bodies both ways: 1 MiB buffers instead of the 4 KiB default.
		WriteBufferSize: 1 << 20,
		ReadBufferSize:  1 << 20,
	}
	rp := &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			// The Host header stays what the guest dialled: the cache builds
			// its blob URLs from it, so they come back through this relay. The
			// URL's host is only the transport's pool key, and is fixed.
			pr.Out.URL.Scheme = "http"
			pr.Out.URL.Host = upstreamKey
			pr.Out.Host = pr.In.Host
			pr.Out.Header.Del(GuestIPHeader)
			pr.Out.Header.Set(GuestIPHeader, guestIP)
		},
		Transport:     tr,
		FlushInterval: -1,
		BufferPool:    bufPool{},
		ErrorLog:      log.New(log.Writer(), "[runner-cache-relay] ", log.LstdFlags),
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) {
			// The cache is down or restarting: a 502 is what run-job.sh's probe
			// and the toolkit already treat as "no cache".
			http.Error(w, "runner cache unreachable", http.StatusBadGateway)
		},
	}
	r := &Relay{
		tr: tr,
		ln: limitListener(ln, MaxConns),
		srv: &http.Server{
			Handler:           rp,
			ReadHeaderTimeout: 30 * time.Second,
			IdleTimeout:       2 * time.Minute,
			MaxHeaderBytes:    64 << 10,
		},
	}
	go func() {
		if err := r.srv.Serve(r.ln); err != nil && err != http.ErrServerClosed {
			log.Printf("[runner-cache-relay] %s: %v", guestIP, err)
		}
	}()
	return r
}

// Close stops listening, drops the VM's open connections, and closes the
// upstream pool. srv.Close ends the guest side, which cancels the in-flight
// requests and so their upstream connections; the idle ones would otherwise
// wait out IdleConnTimeout, buffers and goroutines included.
func (r *Relay) Close() error {
	err := r.srv.Close()
	// srv.Close knows the listener only once Serve has run. Closed here, its path
	// is unlinked now and never again, so never from under the next relay's.
	_ = r.ln.Close()
	r.tr.CloseIdleConnections()
	return err
}

type bufPool struct{}

var pool = sync.Pool{New: func() any { b := make([]byte, 1<<20); return &b }}

func (bufPool) Get() []byte  { return *(pool.Get().(*[]byte)) }
func (bufPool) Put(b []byte) { pool.Put(&b) }

// limitListener closes connections past max at once, so one guest cannot
// hold an unbounded number of host sockets and goroutines.
func limitListener(ln net.Listener, max int) net.Listener {
	return &limited{Listener: ln, sem: make(chan struct{}, max)}
}

type limited struct {
	net.Listener
	sem chan struct{}
}

func (l *limited) Accept() (net.Conn, error) {
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		select {
		case l.sem <- struct{}{}:
			return &releasing{Conn: c, release: func() { <-l.sem }}, nil
		default:
			c.Close()
		}
	}
}

type releasing struct {
	net.Conn
	once    sync.Once
	release func()
}

func (c *releasing) Close() error {
	err := c.Conn.Close()
	c.once.Do(c.release)
	return err
}
