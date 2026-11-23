package fileapi

import (
	"encoding/json"
	"io"
	"net"
	"net/http/httptest"
	"net/url"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// helloGate sits in front of metad's ops port and never answers a hello of
// volume hot (a metad backed up on that volume); every other session passes.
type helloGate struct {
	ln     net.Listener
	target string
	mu     sync.Mutex
	held   []net.Conn
}

func newHelloGate(t *testing.T, target string) *helloGate {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	g := &helloGate{ln: ln, target: target}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go g.serve(c)
		}
	}()
	t.Cleanup(func() {
		ln.Close()
		g.mu.Lock()
		for _, c := range g.held {
			c.Close()
		}
		g.mu.Unlock()
	})
	return g
}

func (g *helloGate) serve(c net.Conn) {
	typ, js, pl, err := wire.ReadFrame(c)
	if err != nil {
		c.Close()
		return
	}
	var h wire2.Hello
	json.Unmarshal(js, &h)
	if h.Volume == "hot" {
		g.mu.Lock()
		g.held = append(g.held, c)
		g.mu.Unlock()
		return
	}
	s, err := net.Dial("tcp", g.target)
	if err != nil {
		c.Close()
		return
	}
	if err := wire.WriteFrame(s, typ, json.RawMessage(js), pl); err != nil {
		c.Close()
		s.Close()
		return
	}
	go func() { io.Copy(s, c); s.Close() }()
	io.Copy(c, s)
	c.Close()
}

// A volume whose session cannot be had answers 503 volume_busy (retryable,
// with Retry-After) within busyWait, for a read and a write alike, and a
// write of another volume meanwhile goes through: the hot volume's open
// holds up no one else.
func TestBusyVolumeFailsFast(t *testing.T) {
	old := busyWait
	busyWait = 300 * time.Millisecond
	defer func() { busyWait = old }()
	r := newRig(t)
	g := newHelloGate(t, r.ops)
	api, err := New(Config{Metad: g.ln.Addr().String(), MetadHTTP: r.http, Token: testToken, Cache: t.TempDir(), Idle: time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	gr := &rig{t: t, ops: g.ln.Addr().String(), http: r.http, api: api, srv: httptest.NewServer(api.Handler())}
	t.Cleanup(func() { gr.srv.Close(); api.Close() })

	busy := func(x resp, took time.Duration, what string) {
		t.Helper()
		m := x.json(t)
		if x.status != 503 || m["code"] != "volume_busy" || m["retryable"] != true || m["retry_after"] == nil || x.hdr.Get("Retry-After") == "" {
			t.Fatalf("%s: %d %s %v, want 503 volume_busy with retry_after", what, x.status, x.body, x.hdr)
		}
		if took > 2*time.Second {
			t.Fatalf("%s took %v", what, took)
		}
	}
	t0 := time.Now()
	x := gr.do("GET", "hot", "stat", url.Values{"path": {"/"}}, nil)
	busy(x, time.Since(t0), "stat")
	t0 = time.Now()
	x = gr.put("hot", "/a.txt", []byte("a"), nil)
	busy(x, time.Since(t0), "put")
	// the hot volume's writer is still opening: another volume writes
	t0 = time.Now()
	if x := gr.put("cold", "/b.txt", []byte("b"), nil); x.status != 201 {
		t.Fatalf("put of another volume: %d %s", x.status, x.body)
	}
	if d := time.Since(t0); d > 5*time.Second {
		t.Fatalf("put of another volume took %v", d)
	}
	t0 = time.Now()
	x = gr.put("hot", "/a.txt", []byte("a"), nil)
	busy(x, time.Since(t0), "second put")
}
