package metad

import (
	"bytes"
	"io"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// The bytes reserved for S3 read bodies never pass the budget however many
// readers ask at once, a request bigger than the whole budget still runs
// (alone), and every waiter gets its turn.
func TestByteBudgetBoundsInFlight(t *testing.T) {
	b := newByteBudget(100)
	var cur, peak atomic.Int64
	var wg sync.WaitGroup
	for i := 0; i < 64; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			n := int64(13 + i%40)
			if i == 7 {
				n = 1000 // larger than the budget
			}
			release := b.take(n)
			w := min(n, 100)
			if v := cur.Add(w); v > peak.Load() {
				peak.Store(v)
			}
			time.Sleep(time.Millisecond)
			cur.Add(-w)
			release()
			release() // idempotent
		}(i)
	}
	wg.Wait()
	if p := peak.Load(); p > 100 {
		t.Fatalf("%d bytes held at once, budget 100", p)
	}
	if b.inUse() != 0 {
		t.Fatalf("%d bytes still reserved", b.inUse())
	}
	if b.waits.Load() == 0 {
		t.Fatal("no take waited: the test did not exercise the bound")
	}
}

// A body of announced length is read into a buffer of exactly that size
// (io.ReadAll's doubling left a pack up to twice its size in memory, pinned
// by the frames sliced from it).
func TestReadBodyExactSize(t *testing.T) {
	body := bytes.Repeat([]byte{7}, 9<<20+123)
	resp := &http.Response{ContentLength: int64(len(body)), Body: io.NopCloser(bytes.NewReader(body))}
	b, err := readBody(resp, 13<<20)
	if err != nil || !bytes.Equal(b, body) {
		t.Fatalf("read %d bytes: %v", len(b), err)
	}
	if cap(b) != len(body) {
		t.Fatalf("buffer cap %d for a %d byte body", cap(b), len(body))
	}
	// unknown length: still bounded by n+1
	resp = &http.Response{ContentLength: -1, Body: io.NopCloser(bytes.NewReader(body))}
	if b, _ = readBody(resp, 1<<20); len(b) != 1<<20+1 {
		t.Fatalf("unknown length read %d bytes, want the n+1 bound", len(b))
	}
}
