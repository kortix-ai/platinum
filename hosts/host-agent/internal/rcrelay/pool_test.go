package rcrelay

import (
	"io"
	"net"
	"net/http"
	"path/filepath"
	"strconv"
	"sync"
	"testing"
	"time"
)

// connTracker is a stand-in cache that counts the upstream connections the
// relay opens and how many are still open. Requests to /hold block until
// release is closed.
type connTracker struct {
	mu      sync.Mutex
	opened  int
	open    int
	release chan struct{}
	inHold  chan struct{}
}

func (c *connTracker) counts() (opened, open int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.opened, c.open
}

// waitOpen polls until want(open) holds or d passes, and returns the last
// count seen.
func (c *connTracker) waitOpen(d time.Duration, want func(int) bool) int {
	end := time.Now().Add(d)
	for {
		_, open := c.counts()
		if want(open) || time.Now().After(end) {
			return open
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func trackingRelay(t *testing.T) (*Relay, string, *connTracker) {
	t.Helper()
	dir := t.TempDir()
	sock := filepath.Join(dir, "cache.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	ct := &connTracker{release: make(chan struct{}), inHold: make(chan struct{}, 1024)}
	srv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/hold" {
				ct.inHold <- struct{}{}
				<-ct.release
			}
			w.Write([]byte("ok"))
		}),
		ConnState: func(_ net.Conn, s http.ConnState) {
			ct.mu.Lock()
			defer ct.mu.Unlock()
			switch s {
			case http.StateNew:
				ct.opened++
				ct.open++
			case http.StateClosed, http.StateHijacked:
				ct.open--
			}
		},
	}
	go srv.Serve(ln)
	t.Cleanup(func() { srv.Close() })
	relaySock := filepath.Join(dir, "vsock.sock_18060")
	rln, err := net.Listen("unix", relaySock)
	if err != nil {
		t.Fatal(err)
	}
	r := Serve(rln, "10.42.7.9", sock)
	t.Cleanup(func() { r.Close() })
	return r, relaySock, ct
}

func get(t *testing.T, c *http.Client, host, path string) {
	t.Helper()
	req, _ := http.NewRequest(http.MethodGet, "http://"+host+path, nil)
	res, err := c.Do(req)
	if err != nil {
		t.Error(err)
		return
	}
	io.Copy(io.Discard, res.Body)
	res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Errorf("%s%s: status %d", host, path, res.StatusCode)
	}
}

// Every request goes to the same unix socket, so the guest's Host header must
// not split the upstream pool: a guest cycling Host values reuses one
// connection instead of growing a pool entry per value.
func TestRelayPoolIgnoresGuestHost(t *testing.T) {
	_, sock, ct := trackingRelay(t)
	c := client(sock)
	for i := 0; i < 40; i++ {
		get(t, c, "h"+strconv.Itoa(i)+".example:7470", "/x")
	}
	if opened, _ := ct.counts(); opened != 1 {
		t.Fatalf("40 sequential requests under 40 Host values opened %d upstream connections, want 1", opened)
	}
}

// The upstream connections the relay keeps idle are capped in total, whatever
// Host values the guest sent.
func TestRelayIdleUpstreamIsCapped(t *testing.T) {
	_, sock, ct := trackingRelay(t)
	const n = 40
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			// A client per request: n parallel guest connections.
			get(t, client(sock), "h"+strconv.Itoa(i%4)+".example:7470", "/hold")
		}(i)
	}
	for i := 0; i < n; i++ {
		select {
		case <-ct.inHold:
		case <-time.After(5 * time.Second):
			t.Fatalf("only %d of %d requests reached the cache", i, n)
		}
	}
	close(ct.release)
	wg.Wait()
	if open := ct.waitOpen(2*time.Second, func(o int) bool { return o <= MaxIdleUpstream }); open > MaxIdleUpstream {
		t.Fatalf("%d upstream connections kept after %d parallel requests finished, want at most %d", open, n, MaxIdleUpstream)
	}
}

// Close drops the upstream pool too, not only the guest side: a torn-down VM
// leaves no idle connections (and their buffers) behind on the cache.
func TestRelayCloseDropsUpstreamPool(t *testing.T) {
	r, sock, ct := trackingRelay(t)
	c := client(sock)
	for i := 0; i < 4; i++ {
		get(t, c, "127.0.0.1:7470", "/x")
	}
	if _, open := ct.counts(); open == 0 {
		t.Fatal("no idle upstream connection to drop: the test proves nothing")
	}
	r.Close()
	if open := ct.waitOpen(2*time.Second, func(o int) bool { return o == 0 }); open != 0 {
		t.Fatalf("%d upstream connections still open after Close", open)
	}
}
