package main

import (
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// blackholeProxy forwards TCP to target until freeze(), after which the
// connections it already carries swallow every byte in both directions, the
// way node-4's connection to the edge did on 2026-10-07. Connections accepted
// after the freeze forward normally.
type blackholeProxy struct {
	ln       net.Listener
	mu       sync.Mutex
	frozen   []*atomic.Bool
	accepted atomic.Int32
}

func newBlackholeProxy(t *testing.T, target string) *blackholeProxy {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	p := &blackholeProxy{ln: ln}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			p.accepted.Add(1)
			up, err := net.Dial("tcp", target)
			if err != nil {
				c.Close()
				continue
			}
			dead := new(atomic.Bool)
			p.mu.Lock()
			p.frozen = append(p.frozen, dead)
			p.mu.Unlock()
			pipe := func(dst, src net.Conn) {
				buf := make([]byte, 32<<10)
				for {
					n, err := src.Read(buf)
					if n > 0 && !dead.Load() {
						if _, werr := dst.Write(buf[:n]); werr != nil {
							return
						}
					}
					if err != nil {
						return
					}
				}
			}
			go pipe(up, c)
			go pipe(c, up)
		}
	}()
	return p
}

func (p *blackholeProxy) freeze() {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, f := range p.frozen {
		f.Store(true)
	}
}

func (p *blackholeProxy) url() string { return "https://" + p.ln.Addr().String() }

func TestControlPlaneTransportLeavesADeadHTTP2Connection(t *testing.T) {
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		io.WriteString(w, "ok")
	}))
	srv.EnableHTTP2 = true
	srv.StartTLS()
	defer srv.Close()

	run := func(t *testing.T, health bool) (thirdErr error, dials int32) {
		proxy := newBlackholeProxy(t, srv.Listener.Addr().String())
		tr := http.DefaultTransport.(*http.Transport).Clone()
		tr.TLSClientConfig = srv.Client().Transport.(*http.Transport).TLSClientConfig.Clone()
		tr.ResponseHeaderTimeout = 300 * time.Millisecond
		if health {
			if err := configureHTTP2Health(tr, 200*time.Millisecond, 200*time.Millisecond, time.Second); err != nil {
				t.Fatal(err)
			}
		} else {
			tr.ForceAttemptHTTP2 = true
		}
		defer tr.CloseIdleConnections()
		c := &http.Client{Transport: tr, Timeout: 2 * time.Second}
		get := func() error {
			resp, err := c.Get(proxy.url())
			if err != nil {
				return err
			}
			defer resp.Body.Close()
			if resp.ProtoMajor != 2 {
				t.Fatalf("want HTTP/2, got %s", resp.Proto)
			}
			_, err = io.ReadAll(resp.Body)
			return err
		}
		if err := get(); err != nil {
			t.Fatalf("first request: %v", err)
		}
		proxy.freeze()
		if err := get(); err == nil {
			t.Fatal("a request on the black-holed connection succeeded")
		}
		time.Sleep(time.Second) // past readIdle + ping
		return get(), proxy.accepted.Load()
	}

	t.Run("with health checks the next request dials a fresh connection", func(t *testing.T) {
		err, dials := run(t, true)
		if err != nil {
			t.Fatalf("request after the dead connection: %v", err)
		}
		if dials != 2 {
			t.Fatalf("want 2 connections, got %d", dials)
		}
	})
	t.Run("without them it keeps using the dead one", func(t *testing.T) {
		if err, dials := run(t, false); err == nil || dials != 1 {
			t.Fatalf("expected the old transport to stay on its dead connection; err=%v dials=%d", err, dials)
		}
	})
}

// http2Configured reports whether http2.ConfigureTransports ran on tr. Built
// with Go 1.26 it leaves an "h2" entry in TLSNextProto; from Go 1.27 on it
// sets Protocols instead. A plain clone of the default transport has neither.
func http2Configured(tr *http.Transport) bool {
	return tr.TLSNextProto["h2"] != nil || (tr.Protocols != nil && tr.Protocols.HTTP2())
}

func TestEveryControlPlaneTransportPings(t *testing.T) {
	if http2Configured(http.DefaultTransport.(*http.Transport).Clone()) {
		t.Fatal("http2Configured holds for a transport without health checks: it proves nothing")
	}
	for name, tr := range map[string]*http.Transport{"poll": pollTransport, "cp": cpTransport} {
		if !http2Configured(tr) {
			t.Errorf("%s transport: HTTP/2 health checks are not configured", name)
		}
	}
}
