package fileapi

import (
	"fmt"
	"net"
	"net/http/httptest"
	"net/url"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
)

// countingListener counts the connections metad accepts.
type countingListener struct {
	net.Listener
	n atomic.Int64
}

func (l *countingListener) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err == nil {
		l.n.Add(1)
	}
	return c, err
}

// A write's reply names the head after it from the volume's writer: no new
// metad session per reply (under load the connects and their TIME_WAIT
// sockets were most of the file API's CPU), and the stamp still shows the
// write.
func TestWriteRepliesOpenNoSessions(t *testing.T) {
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfstest", t.TempDir(), false
	s, err := metad.New(cfg, metad.NewMemKV())
	if err != nil {
		t.Fatal(err)
	}
	inner, _ := net.Listen("tcp", "127.0.0.1:0")
	ol := &countingListener{Listener: inner}
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	r := &rig{t: t, ops: inner.Addr().String(), http: hl.Addr().String()}
	r.api, err = New(Config{Metad: r.ops, MetadHTTP: r.http, Token: testToken, Cache: t.TempDir(), Idle: time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	r.srv = httptest.NewServer(r.api.Handler())
	t.Cleanup(func() { r.srv.Close(); r.api.Close(); s.Close() })

	if x := r.put("v", "warm", []byte("w"), nil); x.status != 201 {
		t.Fatalf("warm put: %d %s", x.status, x.body)
	}
	const n = 50
	before := ol.n.Load()
	prev := ""
	stamps := make([]string, n)
	for i := range n {
		x := r.put("v", "f", []byte(fmt.Sprint(i)), nil)
		if x.status != 201 {
			t.Fatalf("put %d: %d %s", i, x.status, x.body)
		}
		st, _ := x.json(t)["stamp"].(string)
		if !validStamp(st) || st < prev {
			t.Fatalf("put %d: stamp %q after %q", i, st, prev)
		}
		prev, stamps[i] = st, st
	}
	if d := ol.n.Load() - before; d > 0 {
		t.Fatalf("%d writes opened %d metad sessions; want none", n, d)
	}
	// each reply's stamp is at least the write it answers
	for _, i := range []int{0, n / 2, n - 1} {
		x := r.do("GET", "v", "read", url.Values{"path": {"f"}, "at": {stamps[i]}}, nil)
		if x.status != 200 || string(x.body) != fmt.Sprint(i) {
			t.Fatalf("read at the stamp of put %d: %d %q", i, x.status, x.body)
		}
	}
}
