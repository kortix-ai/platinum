package rcrelay

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"io"
	"net"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// upstream is a stand-in cache on a unix socket: it reports the guest header
// and Host it saw, and echoes a PUT body's sha256 or serves n random bytes.
func upstream(t *testing.T, dir string) (string, []byte) {
	t.Helper()
	sock := filepath.Join(dir, "cache.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	blob := make([]byte, 24<<20)
	if _, err := rand.Read(blob); err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("x-seen-guest", strings.Join(r.Header.Values(GuestIPHeader), ","))
		w.Header().Set("x-seen-host", r.Host)
		switch r.Method {
		case http.MethodPut:
			h := sha256.New()
			n, _ := io.Copy(h, r.Body)
			w.Header().Set("x-seen-len", strconv.FormatInt(n, 10))
			w.WriteHeader(http.StatusCreated)
			w.Write(h.Sum(nil))
		default:
			http.ServeContent(w, r, "blob", time.Time{}, bytes.NewReader(blob))
		}
	})}
	go srv.Serve(ln)
	t.Cleanup(func() { srv.Close() })
	return sock, blob
}

func client(sock string) *http.Client {
	return &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", sock)
		},
	}}
}

func startRelay(t *testing.T) (relaySock string, blob []byte) {
	t.Helper()
	dir := t.TempDir()
	up, blob := upstream(t, dir)
	relaySock = filepath.Join(dir, "vsock.sock_18060")
	ln, err := net.Listen("unix", relaySock)
	if err != nil {
		t.Fatal(err)
	}
	r := Serve(ln, "10.42.7.9", up)
	t.Cleanup(func() { r.Close() })
	return relaySock, blob
}

func TestRelayNamesTheVMAndKeepsHost(t *testing.T) {
	sock, blob := startRelay(t)
	req, _ := http.NewRequest(http.MethodGet, "http://127.0.0.1:7470/blob/d/abc", nil)
	// A guest that names another VM is overruled.
	req.Header.Set(GuestIPHeader, "10.42.0.99")
	req.Header.Add(GuestIPHeader, "10.42.0.98")
	res, err := client(sock).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	got, _ := io.ReadAll(res.Body)
	if g := res.Header.Get("x-seen-guest"); g != "10.42.7.9" {
		t.Fatalf("guest header = %q, want only the relay's 10.42.7.9", g)
	}
	if h := res.Header.Get("x-seen-host"); h != "127.0.0.1:7470" {
		t.Fatalf("host = %q, want what the guest dialled", h)
	}
	if !bytes.Equal(got, blob) {
		t.Fatalf("body: %d bytes, want the %d-byte blob", len(got), len(blob))
	}
}

func TestRelayRangesAndUploads(t *testing.T) {
	sock, blob := startRelay(t)
	c := client(sock)
	req, _ := http.NewRequest(http.MethodGet, "http://127.0.0.1:7470/blob/d/abc", nil)
	req.Header.Set("Range", "bytes=4194304-8388607")
	res, err := c.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	part, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != http.StatusPartialContent || !bytes.Equal(part, blob[4194304:8388608]) {
		t.Fatalf("range: status %d, %d bytes", res.StatusCode, len(part))
	}

	body := blob[:9<<20]
	put, _ := http.NewRequest(http.MethodPut, "http://127.0.0.1:7470/blob/u/abc", bytes.NewReader(body))
	res, err = c.Do(put)
	if err != nil {
		t.Fatal(err)
	}
	sum, _ := io.ReadAll(res.Body)
	res.Body.Close()
	want := sha256.Sum256(body)
	if res.StatusCode != http.StatusCreated || !bytes.Equal(sum, want[:]) || res.Header.Get("x-seen-len") != strconv.Itoa(len(body)) {
		t.Fatalf("upload: status %d len %s", res.StatusCode, res.Header.Get("x-seen-len"))
	}
}

func TestRelayCacheDownIs502(t *testing.T) {
	dir := t.TempDir()
	relaySock := filepath.Join(dir, "vsock.sock_18060")
	ln, err := net.Listen("unix", relaySock)
	if err != nil {
		t.Fatal(err)
	}
	r := Serve(ln, "10.42.7.9", filepath.Join(dir, "absent.sock"))
	defer r.Close()
	res, err := client(relaySock).Get("http://127.0.0.1:7470/healthz")
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusBadGateway {
		t.Fatalf("status %d, want 502", res.StatusCode)
	}
}

func TestLimitListenerDropsPastMax(t *testing.T) {
	dir := t.TempDir()
	sock := filepath.Join(dir, "l.sock")
	raw, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	ln := limitListener(raw, 2)
	defer ln.Close()
	accepted := make(chan net.Conn, 4)
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			accepted <- c
		}
	}()
	var conns []net.Conn
	for i := 0; i < 3; i++ {
		c, err := net.Dial("unix", sock)
		if err != nil {
			t.Fatal(err)
		}
		conns = append(conns, c)
	}
	held := []net.Conn{<-accepted, <-accepted}
	// The third is closed by the listener: a read sees EOF.
	conns[2].SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, err := conns[2].Read(make([]byte, 1)); err != io.EOF {
		t.Fatalf("third connection: %v, want EOF", err)
	}
	// Closing one frees a slot.
	held[0].Close()
	c4, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer c4.Close()
	select {
	case c := <-accepted:
		c.Close()
	case <-time.After(2 * time.Second):
		t.Fatal("a freed slot was not reused")
	}
	held[1].Close()
	for _, c := range conns {
		c.Close()
	}
}
