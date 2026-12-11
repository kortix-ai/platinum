package client2

import (
	"bytes"
	crand "crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/access"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/sfstls"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

var http1Client = http.Client{Timeout: 5 * time.Second}

// tlsCred: a valid credential of host h1 for volume va, signed with the
// test metads' secret (a presented credential is always checked).
func tlsCred() string {
	now := time.Now()
	return access.NewKeyring(credTestSecret).Sign(access.Claims{Host: "h1", Vol: "va", Mode: access.RW,
		Iat: now.Unix(), Exp: now.Add(time.Hour).Unix(), Nonce: "n-tls"})
}

// tlsPair is one metad's TLS identity for a test: its server config and
// certificate, and a client config pinned to it.
type tlsPair struct {
	srv  *tls.Config
	cert *x509.Certificate
	cli  *tls.Config
}

// testTLSHandshakes counts the TLS handshakes test metads completed (the
// SFS_TEST_TLS runs assert that TLS carried them).
var testTLSHandshakes atomic.Int64

func makeTLS(t *testing.T) *tlsPair {
	t.Helper()
	dir := t.TempDir()
	if _, err := sfstls.MakeCert(dir, time.Now()); err != nil {
		t.Fatal(err)
	}
	srv, cert, err := sfstls.LoadServer(dir)
	if err != nil {
		t.Fatal(err)
	}
	srv.VerifyConnection = func(tls.ConnectionState) error { testTLSHandshakes.Add(1); return nil }
	return &tlsPair{srv: srv, cert: cert, cli: sfstls.PinConfig(cert)}
}

// testTLS: with SFS_TEST_TLS=1 the shared harnesses (newHenv, newCasEnv,
// TestAppendUploadFailsOverToAnotherMetad) run their metads with -tls
// require and every client with pins, so the same tests run over TLS.
func testTLS(t *testing.T) *tlsPair {
	if os.Getenv("SFS_TEST_TLS") == "" {
		return nil
	}
	return makeTLS(t)
}

// server sets cfg's TLS to require with this identity (nil: plaintext).
func (p *tlsPair) server(cfg *metad.Config) {
	if p != nil {
		cfg.TLSMode, cfg.TLS, cfg.TLSCert = sfstls.Require, p.srv, p.cert
	}
}

func (p *tlsPair) client() *tls.Config {
	if p == nil {
		return nil
	}
	return p.cli
}

// pinsOf: a client config pinned to every identity (nil when TLS is off).
func pinsOf(ps ...*tlsPair) *tls.Config {
	var certs []*x509.Certificate
	for _, p := range ps {
		if p == nil {
			return nil
		}
		certs = append(certs, p.cert)
	}
	return sfstls.PinConfig(certs...)
}

// tap is a TCP proxy that keeps every byte it carries, both ways.
type tap struct {
	ln       net.Listener
	mu       sync.Mutex
	up, down bytes.Buffer // client to server, server to client
	firsts   []byte       // the first byte of each connection, client side
}

func newTap(t *testing.T, target string) *tap {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	p := &tap{ln: ln}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				s, err := net.Dial("tcp", target)
				if err != nil {
					c.Close()
					return
				}
				first := true
				go p.pipe(c, s, &p.down, nil) // server to client
				p.pipe(s, c, &p.up, &first)   // client to server
			}()
		}
	}()
	return p
}

func (p *tap) pipe(dst, src net.Conn, rec *bytes.Buffer, first *bool) {
	defer dst.Close()
	defer src.Close()
	b := make([]byte, 64<<10)
	for {
		n, err := src.Read(b)
		if n > 0 {
			p.mu.Lock()
			if first != nil && *first {
				p.firsts = append(p.firsts, b[0])
				*first = false
			}
			rec.Write(b[:n])
			p.mu.Unlock()
			if _, werr := dst.Write(b[:n]); werr != nil {
				return
			}
		}
		if err != nil {
			return
		}
	}
}

func (p *tap) addr() string { return p.ln.Addr().String() }

// seen: any of the markers in the bytes carried either way.
func (p *tap) seen(markers ...string) []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	var out []string
	for _, m := range markers {
		if bytes.Contains(p.up.Bytes(), []byte(m)) || bytes.Contains(p.down.Bytes(), []byte(m)) {
			out = append(out, m)
		}
	}
	return out
}

func (p *tap) carried() (up, down int, firsts []byte) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.up.Len(), p.down.Len(), append([]byte(nil), p.firsts...)
}

// tlsMetad: a metad on loopback with mode m and identity id (nil: off).
func tlsMetad(t *testing.T, m sfstls.Mode, id *tlsPair) (*metad.Server, string, string) {
	t.Helper()
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfstest", t.TempDir(), false
	cfg.AccessSecret = credTestSecret
	if id != nil {
		cfg.TLSMode, cfg.TLS, cfg.TLSCert = m, id.srv, id.cert
	}
	s, err := metad.New(cfg, metad.NewMemKV())
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(s.WrapTLS(ol, hl))
	t.Cleanup(s.Close)
	return s, ol.Addr().String(), hl.Addr().String()
}

func tlsStat(s *metad.Server, port, k string) int64 {
	m, _ := s.Stats()["tls"].(map[string]any)
	p, _ := m[port].(map[string]int64)
	return p[k]
}

func tlsClient(t *testing.T, ops, http, id string, tc *tls.Config, cred string) (*Client, error) {
	t.Helper()
	c, err := New(Config{Metad: ops, HTTP: http, Vol: "va", Cache: t.TempDir(), ID: id, Mountpoint: "/x", TLS: tc,
		Cred: func() string { return cred }, ReqTimeout: 3 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		c.Close()
		return nil, err
	}
	t.Cleanup(c.Close)
	return c, nil
}

// The DPA's "encryption in transit" for shared volumes: with pins, a
// client's metadata ops (names, small files' bytes, its credential) and its
// chunk transfers (file contents) cross the network only as TLS; the
// plaintext arm proves the tap sees what would leak.
func TestTLSEncryptsTheClientLegs(t *testing.T) {
	for _, on := range []bool{false, true} {
		name := "plaintext-control"
		if on {
			name = "tls"
		}
		t.Run(name, func(t *testing.T) {
			var id *tlsPair
			mode := sfstls.Off
			if on {
				id, mode = makeTLS(t), sfstls.Require
			}
			s, ops, http := tlsMetad(t, mode, id)
			tops, thttp := newTap(t, ops), newTap(t, http)
			cred := tlsCred()
			nameMark, inlineMark, chunkMark := "name-MARKER-5d2a", "inline-MARKER-7b4c", "chunk-MARKER-1e8f"
			w, err := tlsClient(t, tops.addr(), thttp.addr(), "h1/va", id.client(), cred)
			if err != nil {
				t.Fatal(err)
			}
			small := []byte("hello " + inlineMark)
			if _, e := w.LibCreateFile(wire2.RootIno, nameMark, small); e != 0 {
				t.Fatalf("small file: %v", e)
			}
			// incompressible (the client compresses chunks), a marker in each chunk
			big := make([]byte, 3*wire2.ChunkSize+123)
			crand.Read(big)
			for off := 100; off < len(big); off += wire2.ChunkSize {
				copy(big[off:], chunkMark)
			}
			ino, e := w.LibCreateFile(wire2.RootIno, "big", big)
			if e != 0 {
				t.Fatalf("big file: %v", e)
			}
			if e := w.LibFsync(ino); e != 0 {
				t.Fatalf("fsync: %v", e)
			}
			r, err := tlsClient(t, tops.addr(), thttp.addr(), "h1/va/r", id.client(), cred)
			if err != nil {
				t.Fatal(err)
			}
			for n, want := range map[string][]byte{nameMark: small, "big": big} {
				f, e := r.OpenName(wire2.RootIno, n, false)
				if e != 0 {
					t.Fatalf("open %s: %v", n, e)
				}
				got, _, e := f.ReadAll()
				f.Close()
				if e != 0 || !bytes.Equal(got, want) {
					t.Fatalf("read %s back: %v, %d of %d bytes", n, e, len(got), len(want))
				}
			}
			oup, odown, ofirst := tops.carried()
			hup, hdown, hfirst := thttp.carried()
			t.Logf("%s: ops leg %d up / %d down bytes over %d connections (first bytes %x), chunk leg %d up / %d down over %d (%x)",
				name, oup, odown, len(ofirst), ofirst, hup, hdown, len(hfirst), hfirst)
			if hup < len(big) || hdown < len(big) {
				t.Fatalf("the chunk leg carried %d up / %d down bytes: the big file did not cross it", hup, hdown)
			}
			opsSeen, chunkSeen := tops.seen(cred, nameMark, inlineMark), thttp.seen(cred, chunkMark)
			if !on {
				if len(opsSeen) != 3 || len(chunkSeen) != 2 {
					t.Fatalf("plaintext: the tap saw %v on ops and %v on chunks, want every marker (else it proves nothing)", opsSeen, chunkSeen)
				}
				return
			}
			if len(opsSeen) > 0 || len(chunkSeen) > 0 {
				t.Fatalf("IN CLEAR over TLS: ops leg %v, chunk leg %v", opsSeen, chunkSeen)
			}
			for _, b := range append(ofirst, hfirst...) {
				if b != 0x16 {
					t.Fatalf("a connection started with %#x, not a TLS handshake record", b)
				}
			}
			if n := tlsStat(s, "ops", "plain") + tlsStat(s, "http", "plain"); n != 0 {
				t.Fatalf("%d plaintext connections served", n)
			}
			if tlsStat(s, "ops", "tls") < 2 || tlsStat(s, "http", "tls") < 1 {
				t.Fatalf("tls stats %v", s.Stats()["tls"])
			}
		})
	}
}

// require: a client without pins gets no session; it is told why, and
// nothing of the volume is served to it.
func TestTLSRequireRefusesPlaintextClient(t *testing.T) {
	s, ops, http := tlsMetad(t, sfstls.Require, makeTLS(t))
	_, err := tlsClient(t, ops, http, "h1/va", nil, "")
	if err == nil || !strings.Contains(err.Error(), "requires TLS") {
		t.Fatalf("plaintext client against require: %v, want the refusal", err)
	}
	if n := tlsStat(s, "ops", "plain_refused"); n != 1 {
		t.Fatalf("plain_refused %d", n)
	}
	if n := s.Stats()["conns"].(int64); n != 0 {
		t.Fatalf("%d sessions", n)
	}
	// the chunk port refuses too
	resp, err := (&http1Client).Get("http://" + http + "/stats")
	if err == nil {
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != 426 || !strings.Contains(string(b), "requires TLS") {
			t.Fatalf("plaintext GET /stats: %d %q, want 426", resp.StatusCode, b)
		}
	}
	if n := tlsStat(s, "http", "plain_refused"); n != 1 {
		t.Fatalf("http plain_refused %d", n)
	}
}

// A client with pins never talks to a metad it cannot verify: not one in
// plaintext (it sends a ClientHello and gets nothing it accepts), nor one
// whose certificate is not pinned. Its hello (volume, credential) never
// leaves it.
func TestTLSClientRefusesUnverifiedMetad(t *testing.T) {
	cred := tlsCred()
	pinned := makeTLS(t)
	for _, tc := range []struct {
		name string
		mode sfstls.Mode
		id   *tlsPair
	}{{"plaintext metad", sfstls.Off, nil}, {"metad with another certificate", sfstls.Require, makeTLS(t)}} {
		t.Run(tc.name, func(t *testing.T) {
			s, ops, http := tlsMetad(t, tc.mode, tc.id)
			tp := newTap(t, ops)
			_, err := tlsClient(t, tp.addr(), http, "h1/va", pinned.cli, cred)
			if err == nil {
				t.Fatal("connected")
			}
			t.Logf("refused: %v", err)
			if seen := tp.seen(cred, "h1/va"); len(seen) > 0 {
				t.Fatalf("the hello went out: %v", seen)
			}
			if _, _, firsts := tp.carried(); len(firsts) == 0 || firsts[0] != 0x16 {
				t.Fatalf("first bytes %x", firsts)
			}
			if n := s.Stats()["conns"].(int64); n != 0 {
				t.Fatalf("%d sessions", n)
			}
		})
	}
}

// prefer is the rollout state: plaintext and TLS clients of one volume on
// one metad see each other's writes, and the live gauge counts the
// plaintext ones left.
func TestTLSPreferServesMixedClients(t *testing.T) {
	id := makeTLS(t)
	s, ops, http := tlsMetad(t, sfstls.Prefer, id)
	p, err := tlsClient(t, ops, http, "h1/va", nil, "")
	if err != nil {
		t.Fatal(err)
	}
	q, err := tlsClient(t, ops, http, "h2/va", id.cli, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, e := p.LibCreateFile(wire2.RootIno, "from-plain", bytes.Repeat([]byte("p"), wire2.ChunkSize+10)); e != 0 {
		t.Fatal(e)
	}
	if _, e := q.LibCreateFile(wire2.RootIno, "from-tls", bytes.Repeat([]byte("q"), wire2.ChunkSize+10)); e != 0 {
		t.Fatal(e)
	}
	for _, c := range []*Client{p, q} {
		for _, n := range []string{"from-plain", "from-tls"} {
			waitUntil(t, 10*time.Second, func() bool {
				f, e := c.OpenName(wire2.RootIno, n, false)
				if e != 0 {
					return false
				}
				got, _, e := f.ReadAll()
				f.Close()
				return e == 0 && len(got) == wire2.ChunkSize+10
			})
		}
	}
	if tlsStat(s, "ops", "plain_live") != 1 || tlsStat(s, "ops", "tls_live") != 1 {
		t.Fatalf("live gauges %v", s.Stats()["tls"])
	}
	p.Close()
	waitUntil(t, 5*time.Second, func() bool { return tlsStat(s, "ops", "plain_live") == 0 })
}

// The exactly-once append contract across a metad's loss (restart, down
// and back, down past the deadline) holds over TLS: the same test, with
// metad on -tls require and the client pinned.
func TestTLSAppendOutcomeAcrossServerLoss(t *testing.T) {
	t.Setenv("SFS_TEST_TLS", "1")
	before := testTLSHandshakes.Load()
	TestAppendOutcomeAcrossServerLoss(t)
	if testTLSHandshakes.Load() == before {
		t.Fatal("no TLS handshake: the run was not over TLS")
	}
}

// Failover to another metad of the list (a different identity, both in the
// pins) with a chunk upload in flight, over TLS.
func TestTLSAppendUploadFailsOverToAnotherMetad(t *testing.T) {
	t.Setenv("SFS_TEST_TLS", "1")
	before := testTLSHandshakes.Load()
	TestAppendUploadFailsOverToAnotherMetad(t)
	if testTLSHandshakes.Load() == before {
		t.Fatal("no TLS handshake: the run was not over TLS")
	}
}
