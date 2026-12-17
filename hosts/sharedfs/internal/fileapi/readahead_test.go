package fileapi

import (
	"bytes"
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// slowChunks puts a proxy in front of r's chunk port: every chunk GET takes
// delay, live and peak count those in flight, and hook (nil: none) may
// answer one itself (true: it did).
type slowChunks struct {
	live, peak, gets atomic.Int64
	hook             atomic.Pointer[func(w http.ResponseWriter, n int64) bool]
}

func (r *rig) slow(t *testing.T, delay time.Duration) *slowChunks {
	s := &slowChunks{}
	u, _ := url.Parse("http://" + r.http)
	px := httputil.NewSingleHostReverseProxy(u)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		if q.Method != "GET" || !strings.HasPrefix(q.URL.Path, "/chunk/") {
			px.ServeHTTP(w, q)
			return
		}
		n, gets := s.live.Add(1), s.gets.Add(1)
		defer s.live.Add(-1)
		for p := s.peak.Load(); n > p && !s.peak.CompareAndSwap(p, n); p = s.peak.Load() {
		}
		select {
		case <-time.After(delay):
		case <-q.Context().Done():
			return
		}
		if h := s.hook.Load(); h != nil && (*h)(w, gets) {
			return
		}
		px.ServeHTTP(w, q)
	}))
	t.Cleanup(srv.Close)
	r.api.httpBase = srv.URL
	return s
}

// heldNone waits for no read-ahead to be held any more.
func (r *rig) heldNone(t *testing.T) {
	t.Helper()
	for end := time.Now().Add(5 * time.Second); len(r.api.ahead) > 0; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("%d read-ahead chunks still held after the reads ended", len(r.api.ahead))
		}
	}
}

// A large GET fetches chunks ahead of the one it writes, never more than
// aheadChunks at once, and every range of it is the file's own bytes.
func TestReadAhead(t *testing.T) {
	r := newRig(t)
	body := randBytes(20<<20 + 12345)
	copy(body[3<<20:], make([]byte, 2<<20)) // zero chunks among them
	if p := r.put("v", "/big", body, nil); p.status != 201 {
		t.Fatalf("put: %d %s", p.status, p.body)
	}
	s := r.slow(t, 20*time.Millisecond)
	// the first chunk is fetched alone: nothing competes with the first byte
	alone := func(w http.ResponseWriter, n int64) bool {
		if g := s.gets.Load(); n == 1 && g != 1 {
			t.Errorf("%d chunks asked for before the first arrived", g)
		}
		return false
	}
	s.hook.Store(&alone)
	if g := r.do("GET", "v", "read", url.Values{"path": {"/big"}}, nil); g.status != 200 || !bytes.Equal(g.body, body) {
		t.Fatalf("read: %d, %d bytes, equal=%v", g.status, len(g.body), bytes.Equal(g.body, body))
	}
	if p := s.peak.Load(); p < 2 || p > aheadChunks {
		t.Fatalf("%d chunks in flight at most, want 2..%d", p, aheadChunks)
	}
	for _, rg := range [][2]int{{0, 1}, {1<<20 - 1, 2}, {1 << 20, 1 << 20}, {5<<20 - 7, 9<<20 + 3}, {20 << 20, 12345}, {20<<20 + 12344, 1}, {20<<20 + 12345, 0}} {
		q := url.Values{"path": {"/big"}, "off": {strconv.Itoa(rg[0])}, "len": {strconv.Itoa(rg[1])}}
		if g := r.do("GET", "v", "read", q, nil); g.status != 200 || !bytes.Equal(g.body, body[rg[0]:rg[0]+rg[1]]) {
			t.Fatalf("range %v: %d, %d bytes", rg, g.status, len(g.body))
		}
	}
	// one chunk asked for is one chunk fetched
	n := s.gets.Load()
	r.do("GET", "v", "read", url.Values{"path": {"/big"}, "off": {"7"}, "len": {"100"}}, nil)
	if d := s.gets.Load() - n; d != 1 {
		t.Fatalf("a read inside one chunk fetched %d", d)
	}
	r.heldNone(t)
}

// Holes read as zeros in their place among fetched chunks.
func TestReadAheadSparse(t *testing.T) {
	r := newRig(t)
	c := r.mount("v", "h1", nil)
	f, _, e := c.Create(wire2.RootIno, "sparse", 0o644, true, false)
	if e != 0 {
		t.Fatal(e)
	}
	want := make([]byte, 12<<20+5)
	for _, off := range []int{2<<20 + 100, 9 << 20, 12 << 20} {
		b := randBytes(5)
		copy(want[off:], b)
		if e := f.WriteAt(b, int64(off)); e != 0 {
			t.Fatal(e)
		}
	}
	if e := f.Fsync(); e != 0 {
		t.Fatal(e)
	}
	defer f.Close()
	r.slow(t, time.Millisecond)
	if g := r.do("GET", "v", "read", url.Values{"path": {"/sparse"}}, nil); !bytes.Equal(g.body, want) {
		t.Fatalf("sparse read: %d, %d bytes of %d", g.status, len(g.body), len(want))
	}
}

// A reader that goes away ends its fetches at once, also one waiting to
// retry, and gives back what it held.
func TestReadAheadCancel(t *testing.T) {
	r := newRig(t)
	if p := r.put("v", "/big", randBytes(32<<20), nil); p.status != 201 {
		t.Fatalf("put: %d", p.status)
	}
	s := r.slow(t, 0)
	fail := func(w http.ResponseWriter, n int64) bool {
		http.Error(w, "no", 500)
		return true
	}
	ctx, cancel := context.WithCancel(context.Background())
	req, _ := http.NewRequestWithContext(ctx, "GET", r.srv.URL+"/v1/volumes/v/read?path=/big", nil)
	req.Header.Set("Authorization", "Bearer "+testToken)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.ReadFull(res.Body, make([]byte, 1<<20)); err != nil {
		t.Fatal(err)
	}
	s.hook.Store(&fail)
	go io.Copy(io.Discard, res.Body)
	for n, end := s.gets.Load(), time.Now().Add(5*time.Second); s.gets.Load() < n+2 && time.Now().Before(end); {
		time.Sleep(time.Millisecond)
	}
	cancel()
	res.Body.Close()
	r.heldNone(t)
	n := s.gets.Load()
	time.Sleep(300 * time.Millisecond)
	if d := s.gets.Load() - n; d > 0 {
		t.Fatalf("%d more fetches after the reader left", d)
	}
}

// A chunk that cannot be had, or whose bytes are not its name's, cuts the
// answer short: what was sent is a prefix of the file, never other bytes.
func TestReadAheadBadChunk(t *testing.T) {
	r := newRig(t)
	body := randBytes(16 << 20)
	if p := r.put("v", "/big", body, nil); p.status != 201 {
		t.Fatalf("put: %d", p.status)
	}
	s := r.slow(t, time.Millisecond)
	bad := func(w http.ResponseWriter, n int64) bool {
		if n < 6 {
			return false
		}
		w.Write(body[:1<<20]) // another chunk's bytes
		return true
	}
	s.hook.Store(&bad)
	req, _ := http.NewRequest("GET", r.srv.URL+"/v1/volumes/v/read?path=/big&off=7", nil)
	req.Header.Set("Authorization", "Bearer "+testToken)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	got, err := io.ReadAll(res.Body)
	if err == nil || len(got) >= len(body)-7 || !bytes.Equal(got, body[7:7+len(got)]) {
		t.Fatalf("read with a bad chunk: %d bytes, err %v", len(got), err)
	}
	r.heldNone(t)
}

// Readers that stop reading hold at most aheadMax chunks between them, and
// another read still completes.
func TestReadAheadBounded(t *testing.T) {
	r := newRig(t)
	body := randBytes(24 << 20)
	if p := r.put("v", "/big", body, nil); p.status != 201 {
		t.Fatalf("put: %d", p.status)
	}
	s := r.slow(t, 0)
	var conns []net.Conn
	for i := 0; i < 2*aheadMax/(aheadChunks-1); i++ {
		nc, err := net.Dial("tcp", r.srv.Listener.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		nc.(*net.TCPConn).SetReadBuffer(4096)
		io.WriteString(nc, "GET /v1/volumes/v/read?path=/big HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer "+testToken+"\r\n\r\n")
		t.Cleanup(func() { nc.Close() }) // before the rig's, which waits for them
		conns = append(conns, nc)
	}
	for end := time.Now().Add(10 * time.Second); len(r.api.ahead) < aheadMax && time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
	}
	if n := len(r.api.ahead); n != aheadMax {
		t.Fatalf("stalled readers hold %d chunks, want the bound %d reached", n, aheadMax)
	}
	s.peak.Store(0)
	if g := r.do("GET", "v", "read", url.Values{"path": {"/big"}}, nil); !bytes.Equal(g.body, body) {
		t.Fatalf("read beside stalled readers: %d, %d bytes", g.status, len(g.body))
	}
	for _, nc := range conns {
		nc.Close()
	}
	r.heldNone(t)
}

// Reads of two volumes and of two versions of one file at once each get
// their own bytes.
func TestReadAheadConcurrentVersions(t *testing.T) {
	r := newRig(t)
	type want struct {
		vol, at string
		body    []byte
	}
	var ws []want
	for _, vol := range []string{"v1", "v1", "v2"} {
		b := randBytes(11<<20 + 77)
		p := r.put(vol, "/f", b, nil)
		if p.status != 201 {
			t.Fatalf("put: %d %s", p.status, p.body)
		}
		ws = append(ws, want{vol, p.json(t)["stamp"].(string), b})
	}
	r.slow(t, 2*time.Millisecond)
	errs := make(chan string, 64)
	n := 0
	for i := 0; i < 5; i++ {
		for _, w := range ws {
			n++
			go func() {
				req, _ := http.NewRequest("GET", r.srv.URL+"/v1/volumes/"+w.vol+"/read?path=/f&at="+w.at, nil)
				req.Header.Set("Authorization", "Bearer "+testToken)
				res, err := http.DefaultClient.Do(req)
				if err != nil {
					errs <- err.Error()
					return
				}
				defer res.Body.Close()
				if b, err := io.ReadAll(res.Body); err != nil || !bytes.Equal(b, w.body) {
					errs <- "wrong bytes of " + w.vol + " at " + w.at
					return
				}
				errs <- ""
			}()
		}
	}
	for ; n > 0; n-- {
		if e := <-errs; e != "" {
			t.Error(e)
		}
	}
	r.heldNone(t)
}
