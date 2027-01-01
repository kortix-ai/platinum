package client2

import (
	"context"
	"crypto/rand"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
)

// hungMetad: a listener that takes connections and never answers (a metad
// stopped: SIGSTOP, a wedged process). Not refusing: the kernel completes
// the handshake and buffers what is sent.
func hungMetad(t *testing.T) string {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var held []net.Conn
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			mu.Lock()
			held = append(held, c)
			mu.Unlock()
		}
	}()
	t.Cleanup(func() {
		ln.Close()
		mu.Lock()
		for _, c := range held {
			c.Close()
		}
		mu.Unlock()
	})
	return ln.Addr().String()
}

// liveMetad: a chunk store that answers (PUT stores, GET serves).
func liveMetad(t *testing.T) (addr string, puts func() int) {
	var mu sync.Mutex
	m := map[string][]byte{}
	n := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sha := strings.TrimPrefix(r.URL.Path, "/chunk/")
		switch r.Method {
		case "PUT":
			b, _ := io.ReadAll(r.Body)
			mu.Lock()
			m[sha] = b
			n++
			mu.Unlock()
		case "GET":
			mu.Lock()
			b, ok := m[sha]
			mu.Unlock()
			if !ok {
				http.NotFound(w, r)
				return
			}
			w.Write(b)
		}
	}))
	t.Cleanup(srv.Close)
	return strings.TrimPrefix(srv.URL, "http://"), func() int { mu.Lock(); defer mu.Unlock(); return n }
}

// idStartingAt: a client id whose store starts on metad i of n.
func idStartingAt(i, n int) string {
	for k := 0; ; k++ {
		id := "h/" + strings.Repeat("x", k)
		if wire.StartIndex(id, n) == i {
			return id
		}
	}
}

// TestChunkFailoverHungHome: the client's own metad hangs (takes the
// connection, never answers). A chunk PUT and an uncached GET go to the
// other metad within their deadlines instead of failing with them: an
// attempt does not use up the whole context while another metad is left.
// Before: the PUT waited its whole context on the hung metad (no
// per-attempt bound) and the GET, whose per-attempt bound equals the read
// deadline (ReqTimeout both), never reached the other one.
func TestChunkFailoverHungHome(t *testing.T) {
	hung := hungMetad(t)
	live, puts := liveMetad(t)
	st := newStore(hung+","+live, "v", "", idStartingAt(0, 2))
	st.attempt, st.outage = 2*time.Second, 8*time.Second // ReqTimeout, putMax (scaled down)

	raw := make([]byte, 256<<10)
	rand.Read(raw)
	sha := shaHex(raw)

	// a PUT inside a publish: bounded by putMax, as data.go upload does
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	t0 := time.Now()
	err := st.putChunk(ctx, sha, raw)
	cancel()
	if err != nil {
		t.Fatalf("PUT with the own metad hung: %v (after %v)", err, time.Since(t0))
	}
	if puts() != 1 {
		t.Fatalf("live metad got %d PUTs, want 1", puts())
	}
	t.Logf("PUT stored on the other metad after %v", time.Since(t0).Round(time.Millisecond))

	// an uncached read: bounded by ReqTimeout, as readahead does, which is
	// also the per-attempt bound
	ctx, cancel = context.WithTimeout(context.Background(), st.attempt)
	t0 = time.Now()
	b, err := st.getChunk(ctx, sha)
	cancel()
	if err != nil || string(b) != string(raw) {
		t.Fatalf("GET with the own metad hung: %v (after %v)", err, time.Since(t0))
	}
	// the hung metad stopped answering: tried last for a while, so the
	// next read does not wait on it at all
	t0 = time.Now()
	ctx, cancel = context.WithTimeout(context.Background(), st.attempt)
	_, err = st.getChunk(ctx, sha)
	cancel()
	if err != nil || time.Since(t0) > time.Second {
		t.Fatalf("second GET: %v after %v (the hung metad is still tried first)", err, time.Since(t0))
	}
}

// TestChunkLostEndsInFlight: the ops connection gives up on the metad (its
// silence limit: lost) while a chunk PUT to it waits for an answer: the
// PUT moves on to the other metad at once, not after its own bound.
func TestChunkLostEndsInFlight(t *testing.T) {
	hung := hungMetad(t)
	live, puts := liveMetad(t)
	st := newStore(hung+","+live, "v", "", idStartingAt(0, 2))
	st.attempt, st.outage = time.Minute, time.Minute

	raw := []byte("chunk bytes")
	done := make(chan error, 1)
	t0 := time.Now()
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 4*time.Minute)
		defer cancel()
		done <- st.putChunk(ctx, shaHex(raw), raw)
	}()
	time.Sleep(300 * time.Millisecond)
	if puts() != 0 {
		t.Fatal("PUT went to the other metad before the own one was given up on")
	}
	st.lost(0, 2, errors.New("metad silent for 6s"))
	select {
	case err := <-done:
		if err != nil || puts() != 1 {
			t.Fatalf("PUT after lost: %v (live PUTs %d)", err, puts())
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("PUT still waiting on the lost metad %v after", time.Since(t0))
	}
	if o := st.order(); o[0] != 1 {
		t.Fatalf("order after lost: %v, want the other metad first", o)
	}
	st.follow(0, 2) // the ops connection is back on it: it answered
	if o := st.order(); o[0] != 0 {
		t.Fatalf("order after follow: %v, want metad 0 first", o)
	}
	st.follow(1, 3) // a list of another length: not followed
	if o := st.order(); o[0] != 0 {
		t.Fatalf("order after a mismatched follow: %v", o)
	}
}

// TestChunkRefusedStaysFast: a metad that refuses connections (killed,
// restarting) is passed over at once, as before.
func TestChunkRefusedStaysFast(t *testing.T) {
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	dead := ln.Addr().String()
	ln.Close()
	live, _ := liveMetad(t)
	st := newStore(dead+","+live, "v", "", idStartingAt(0, 2))
	st.attempt, st.outage = 15*time.Second, time.Minute
	raw := []byte("x")
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	t0 := time.Now()
	if err := st.putChunk(ctx, shaHex(raw), raw); err != nil {
		t.Fatal(err)
	}
	if d := time.Since(t0); d > 500*time.Millisecond {
		t.Fatalf("PUT past a refusing metad took %v", d)
	}
	if b, err := st.getChunk(ctx, shaHex(raw)); err != nil || string(b) != "x" {
		t.Fatalf("GET: %q %v", b, err)
	}
}
