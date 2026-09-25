package regionalcache

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// memNode is a cache node reduced to its contract: GET answers what a PUT
// stored, 404 otherwise.
type memNode struct {
	mu     sync.Mutex
	chunks map[string][]byte
	gets   int
}

func (n *memNode) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	sha := strings.TrimPrefix(r.URL.Path, "/v1/chunks/")
	n.mu.Lock()
	defer n.mu.Unlock()
	switch r.Method {
	case http.MethodGet:
		n.gets++
		b, ok := n.chunks[sha]
		if !ok {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write(b)
	case http.MethodPut:
		b, _ := io.ReadAll(r.Body)
		n.chunks[sha] = b
		w.WriteHeader(http.StatusCreated)
	}
}

func (n *memNode) has(sha string) bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	_, ok := n.chunks[sha]
	return ok
}

// Adding a node to the ring moves every chunk it wins onto it, empty. The
// chunk's warm copy is still on the node that owned it before, which the new
// ring ranks second. Reads must find it there instead of going to S3, and
// copy it onto the new owner so the detour is paid once.
func TestNodeJoinKeepsWarmChunksReachableAndMovesThem(t *testing.T) {
	old, joined := &memNode{chunks: map[string][]byte{}}, &memNode{chunks: map[string][]byte{}}
	oldSrv, joinedSrv := httptest.NewServer(old), httptest.NewServer(joined)
	defer oldSrv.Close()
	defer joinedSrv.Close()

	before := newTestClient(t, Config{Endpoints: []Endpoint{{URL: oldSrv.URL, Weight: 100}}, BearerToken: "t"})
	after := newTestClient(t, Config{Endpoints: []Endpoint{{URL: oldSrv.URL, Weight: 100}, {URL: joinedSrv.URL, Weight: 100}}, BearerToken: "t"})

	// A chunk the joining node wins, written while the old node was alone.
	var sha string
	for i := 0; ; i++ {
		sum := sha256.Sum256([]byte{byte(i), byte(i >> 8)})
		sha = hex.EncodeToString(sum[:])
		if after.order(sha)[0].base.String() == joinedSrv.URL {
			break
		}
	}
	if err := before.PutProducer(context.Background(), sha, []byte("warm")); err != nil || !old.has(sha) {
		t.Fatalf("seed: err=%v", err)
	}

	got, err := after.Get(context.Background(), sha)
	if err != nil || string(got) != "warm" {
		t.Fatalf("read after join: got=%q err=%v (the warm copy was stranded)", got, err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for !joined.has(sha) {
		if time.Now().After(deadline) {
			t.Fatal("the chunk was never copied onto its new owner")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if m := after.Snapshot(); m.Hits != 1 || m.Misses != 0 || m.RunnerUpHits != 1 || m.ReadRepairs != 1 {
		t.Fatalf("metrics=%+v", m)
	}

	// Once repaired, the owner answers and the old node is not asked again.
	oldGets := old.gets
	if _, err := after.Get(context.Background(), sha); err != nil {
		t.Fatal(err)
	}
	if old.gets != oldGets {
		t.Fatalf("old node asked again after repair")
	}
}

// An owner that stops taking writes must not take its share of the keyspace
// to S3 with it: fills go to the runner-up, which is where reads fail over.
func TestOwnerRefusingWritesFillsAndServesFromRunnerUp(t *testing.T) {
	down := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer down.Close()
	up := &memNode{chunks: map[string][]byte{}}
	upSrv := httptest.NewServer(up)
	defer upSrv.Close()
	c := newTestClient(t, Config{Endpoints: []Endpoint{{URL: down.URL}, {URL: upSrv.URL}}, BearerToken: "t"})

	var sha string
	for i := 0; ; i++ {
		sum := sha256.Sum256([]byte{byte(i), byte(i >> 8)})
		sha = hex.EncodeToString(sum[:])
		if c.order(sha)[0].base.String() == down.URL {
			break
		}
	}
	// The first refusal stands the owner down; the next write goes around it.
	_ = c.PutProducer(context.Background(), sha, []byte("fresh"))
	if err := c.PutProducer(context.Background(), sha, []byte("fresh")); err != nil || !up.has(sha) {
		t.Fatalf("fill was not redirected to the runner-up: err=%v", err)
	}
	if got, err := c.Get(context.Background(), sha); err != nil || string(got) != "fresh" {
		t.Fatalf("read did not fail over: got=%q err=%v", got, err)
	}
	if m := c.Snapshot(); m.FillsRedirected != 1 || m.RunnerUpHits != 1 {
		t.Fatalf("metrics=%+v", m)
	}
}
