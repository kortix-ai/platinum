package client2

import (
	"bytes"
	"net"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/access"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

const credTestSecret = "cred-test-secret-0123456789"

// credMetad: a metad keyed by credTestSecret; enforce = -allow has "cred".
func credMetad(t *testing.T, enforce bool) (*metad.Server, string, string) {
	t.Helper()
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfstest", t.TempDir(), false
	cfg.AccessSecret = credTestSecret
	if enforce {
		cfg.Allow = "cred," + metad.DefaultAllow
	}
	s, err := metad.New(cfg, metad.NewMemKV())
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	t.Cleanup(s.Close)
	return s, ol.Addr().String(), hl.Addr().String()
}

func accessStat(s *metad.Server, k string) int64 {
	return s.Stats()["access"].(map[string]int64)[k]
}

// credSource: a Config.Cred the test swaps, as the host-agent rewrites the
// credential file.
type credSource struct {
	mu  sync.Mutex
	tok string
}

func (c *credSource) get() string    { c.mu.Lock(); defer c.mu.Unlock(); return c.tok }
func (c *credSource) set(tok string) { c.mu.Lock(); c.tok = tok; c.mu.Unlock() }

func credClient(t *testing.T, ops, http string, src *credSource, nonces chan string) *Client {
	t.Helper()
	c, err := New(Config{Metad: ops, HTTP: http, Vol: "va", Cache: t.TempDir(), ID: "h1/va", Mountpoint: "/x",
		Cred: src.get, CredPoll: 50 * time.Millisecond, OnCred: func(n string) { nonces <- n }})
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	return c
}

func waitNonce(t *testing.T, nonces chan string, what string) string {
	t.Helper()
	select {
	case n := <-nonces:
		return n
	case <-time.After(10 * time.Second):
		t.Fatalf("%s: no credential accepted", what)
		return ""
	}
}

// Rollout: a client that connected before its host had a credential (metad
// admitted it unscoped) presents the credential as soon as it is issued, so
// no unscoped session is left when -allow gains "cred".
func TestCredIssuedAfterConnect(t *testing.T) {
	s, ops, http := credMetad(t, false)
	src := &credSource{}
	nonces := make(chan string, 8)
	c := credClient(t, ops, http, src, nonces)
	if _, e := c.Mkdir(wire2.RootIno, "before", 0o755); e != 0 {
		t.Fatal(e)
	}
	if n := accessStat(s, "uncredentialed_live"); n != 1 {
		t.Fatalf("uncredentialed_live=%d, want 1", n)
	}
	keys := access.NewKeyring(credTestSecret)
	src.set(keys.Mint("h1", "va", access.RW, time.Minute))
	waitNonce(t, nonces, "issued after connect")
	if _, e := c.Mkdir(wire2.RootIno, "after", 0o755); e != 0 {
		t.Fatal(e)
	}
	if n := accessStat(s, "uncredentialed_live"); n != 0 {
		t.Fatalf("uncredentialed_live=%d after the credential arrived, want 0", n)
	}
	if n := accessStat(s, "credentialed"); n != 1 {
		t.Fatalf("credentialed=%d, want 1", n)
	}
}

// A control plane outage longer than a credential's lifetime: metad ends the
// session at expiry and refuses the expired credential, the client keeps
// retrying, and the first renewal after the outage brings the same mount
// back (no remount, nothing lost).
func TestCredRenewedAfterExpiry(t *testing.T) {
	_, ops, http := credMetad(t, true)
	keys := access.NewKeyring(credTestSecret)
	src := &credSource{tok: keys.Mint("h1", "va", access.RW, 2*time.Second)}
	nonces := make(chan string, 8)
	c := credClient(t, ops, http, src, nonces)
	first := waitNonce(t, nonces, "first")
	d, e := c.Mkdir(wire2.RootIno, "kept", 0o755)
	if e != 0 {
		t.Fatal(e)
	}
	time.Sleep(3 * time.Second) // expired, no renewal: metad closed the session
	if c.k.connected() {
		t.Fatal("still connected on an expired credential")
	}
	src.set(keys.Mint("h1", "va", access.RW, time.Minute)) // the control plane is back
	if n := waitNonce(t, nonces, "renewed"); n == first {
		t.Fatal("reconnected with the expired credential")
	}
	got, e := c.Getattr(d.Ino, true)
	if e != 0 || got.Ino != d.Ino {
		t.Fatalf("after the outage: %v %+v", e, got)
	}
	if _, e := c.Mkdir(wire2.RootIno, "after", 0o755); e != 0 {
		t.Fatal(e)
	}
}

// remoteListener: a listener whose connections report a source on another
// host, so metad treats its own test clients as other hosts' (it lets
// requests from its own host through without a credential).
type remoteListener struct{ net.Listener }

type remoteConn struct{ net.Conn }

func (l remoteListener) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	return remoteConn{c}, nil
}

func (c remoteConn) RemoteAddr() net.Addr {
	return &net.TCPAddr{IP: net.ParseIP("10.1.2.3"), Port: 40000}
}

// Chunk requests carry the session's credential (wire2.AccessHeader): with
// "chunkcred" in metad's -allow, a client writes and another reads a
// chunked file, and metad counts every chunk request credentialed. A client
// that sent none got 401 on every chunk.
func TestChunkRequestsCarryCredential(t *testing.T) {
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfstest", t.TempDir(), false
	cfg.AccessSecret = credTestSecret
	cfg.Allow = "cred,chunkcred," + metad.DefaultAllow
	s, err := metad.New(cfg, metad.NewMemKV())
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, remoteListener{hl})
	t.Cleanup(s.Close)
	keys := access.NewKeyring(credTestSecret)
	now := time.Now()
	src := &credSource{tok: keys.Sign(access.Claims{Host: "h1", Vol: "va", Mode: access.RW, Iat: now.Unix(), Exp: now.Add(time.Hour).Unix(), Nonce: "n1", Org: "orgA"})}
	open := func(id string) *Client {
		c, err := New(Config{Metad: ol.Addr().String(), HTTP: hl.Addr().String(), Vol: "va", Cache: t.TempDir(), ID: id, Mountpoint: "/x", Cred: src.get})
		if err != nil {
			t.Fatal(err)
		}
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(c.Close)
		return c
	}
	w := open("h1/va")
	data := make([]byte, 3*wire2.ChunkSize+123)
	for i := range data {
		data[i] = byte(i * 7)
	}
	ino, e := w.LibCreateFile(wire2.RootIno, "big", data)
	if e != 0 {
		t.Fatalf("write: %v", e)
	}
	if e := w.LibFsync(ino); e != 0 {
		t.Fatalf("fsync: %v", e)
	}
	r := open("h1/va/b")
	f, e := r.OpenName(wire2.RootIno, "big", false)
	if e != 0 {
		t.Fatalf("open: %v", e)
	}
	got, _, e := f.ReadAll()
	f.Close()
	if e != 0 || !bytes.Equal(got, data) {
		t.Fatalf("read back: %v, %d of %d bytes equal", e, len(got), len(data))
	}
	if n := accessStat(s, "chunk_refused"); n != 0 {
		t.Fatalf("chunk_refused=%d", n)
	}
	if n := accessStat(s, "chunk_credentialed"); n < 4 {
		t.Fatalf("chunk_credentialed=%d, want the PUTs and GETs of 4 chunks", n)
	}
}
