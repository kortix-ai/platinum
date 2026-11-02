package cas

import (
	"context"
	"io"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	pts3 "github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
)

// stragglerS3 answers every request at once, except that the first PUT of
// the first chunk it sees gets no response until the client gives up, as
// about one PUT in 500 does at the provider.
type stragglerS3 struct {
	mu       sync.Mutex
	target   string
	puts     map[string]int
	stalled  atomic.Int64
	putTotal atomic.Int64
}

func (s *stragglerS3) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodHead:
		w.WriteHeader(http.StatusNotFound)
		return
	case http.MethodPut:
	default:
		w.WriteHeader(http.StatusOK)
		return
	}
	_, _ = io.Copy(io.Discard, r.Body)
	s.putTotal.Add(1)
	s.mu.Lock()
	if s.target == "" && strings.Contains(r.URL.Path, "/chunks/") {
		s.target = r.URL.Path
	}
	s.puts[r.URL.Path]++
	stall := r.URL.Path == s.target && s.puts[r.URL.Path] == 1
	s.mu.Unlock()
	if stall {
		s.stalled.Add(1)
		select {
		case <-r.Context().Done():
			return
		case <-time.After(20 * time.Second):
		}
	}
	w.Header().Set("ETag", `"x"`)
	w.WriteHeader(http.StatusOK)
}

func withPutTail(t *testing.T, tail *pts3.PutTail) {
	t.Helper()
	old := putTail
	putTail = tail
	t.Cleanup(func() { putTail = old })
}

// warmTail has seen enough fast PUTs of size bytes that anything past its
// floor is a straggler.
func warmTail(size int) *pts3.PutTail {
	tail := pts3.NewPutTail()
	for i := 0; i < 64; i++ {
		tail.Observe(size, 10*time.Millisecond)
	}
	return tail
}

// One chunk PUT that never answers must not hold the whole upload for the
// per-try timeout (60 s): it gets a twin after the straggler delay, and the
// upload finishes with one extra PUT.
func TestChunkAndUpload_StragglerPutIsHedged(t *testing.T) {
	withPutTail(t, warmTail(ChunkSize))
	srv := &stragglerS3{puts: map[string]int{}}
	const chunks = 32
	up, path := newCancelRig(t, srv, chunks)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	start := time.Now()
	if _, err := ChunkAndUpload(ctx, up, path, "tpl-straggler", UploadOptions{Parallelism: 8}); err != nil {
		t.Fatal(err)
	}
	took := time.Since(start)
	if srv.stalled.Load() != 1 {
		t.Fatalf("fixture stalled %d PUTs, want 1", srv.stalled.Load())
	}
	if took > 5*time.Second {
		t.Fatalf("upload took %s behind one stalled PUT", took)
	}
	// chunks + manifest + one twin.
	if got := srv.putTotal.Load(); got != chunks+2 {
		t.Fatalf("%d PUTs, want %d", got, chunks+2)
	}
}

// slowAllS3 answers every PUT after delay, so every PUT looks like a
// straggler to a tracker that only knows fast ones.
type slowAllS3 struct {
	delay time.Duration
	puts  atomic.Int64
}

func (s *slowAllS3) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodHead {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	_, _ = io.Copy(io.Discard, r.Body)
	if r.Method == http.MethodPut {
		s.puts.Add(1)
	}
	select {
	case <-r.Context().Done():
		return
	case <-time.After(s.delay):
	}
	w.Header().Set("ETag", `"x"`)
	w.WriteHeader(http.StatusOK)
}

// When the whole bucket slows down, twins stay within the tracker's budget:
// the saved burst (8), 2% of the PUTs started, and the time refill.
func TestChunkAndUpload_StragglerHedgesStayWithinBudget(t *testing.T) {
	// A fresh tracker hedges at its ceiling (2 s + body) until it has
	// samples; every PUT here takes longer than that.
	tail := pts3.NewPutTail()
	withPutTail(t, tail)
	srv := &slowAllS3{delay: 2500 * time.Millisecond}
	const chunks = 100
	up, path := newCancelRig(t, srv, chunks)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	start := time.Now()
	if _, err := ChunkAndUpload(ctx, up, path, "tpl-budget", UploadOptions{Parallelism: 64}); err != nil {
		t.Fatal(err)
	}
	objects := int64(chunks + 1)
	extra := srv.puts.Load() - objects
	// The burst, 2% of the PUTs, and one twin per second of refill.
	if budget := int64(8) + objects*2/100 + int64(time.Since(start).Seconds()) + 1; extra > budget {
		t.Fatalf("%d twins for %d PUTs, budget %d", extra, objects, budget)
	}
	if extra == 0 {
		t.Fatal("no straggler was hedged")
	}
	t.Logf("%d PUTs for %d objects", srv.puts.Load(), objects)
}
