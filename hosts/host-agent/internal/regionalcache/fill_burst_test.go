package regionalcache

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

// One restore of a snapshot the cache has lost reads ~2,000 chunks from S3 in
// a few seconds and offers every one back as a refill. At 64 MiB with two
// workers, prod dropped 29-64% of them, and the next host to resume the same
// snapshot paid S3 again. With the defaults, a burst like that must land.
func TestRestoreSizedRefillBurstIsStoredNotDropped(t *testing.T) {
	var stored atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		time.Sleep(5 * time.Millisecond)
		stored.Add(1)
		w.WriteHeader(http.StatusCreated)
	}))
	defer srv.Close()
	c := newTestClient(t, Config{Endpoints: []Endpoint{{URL: srv.URL}}, BearerToken: "t"})

	const chunks = 1000
	blob := make([]byte, 100<<10)
	for i := 0; i < chunks; i++ {
		sum := sha256.Sum256([]byte{byte(i), byte(i >> 8)})
		if err := c.Put(context.Background(), hex.EncodeToString(sum[:]), blob); err != nil {
			t.Fatalf("refill %d refused: %v (dropped %d so far)", i, err, c.Snapshot().FillsDropped)
		}
	}
	deadline := time.Now().Add(10 * time.Second)
	// Receiving the request precedes the client's response and metric accounting.
	// Wait for both observations before checking that every refill was stored.
	for stored.Load() < chunks || c.Snapshot().FillsStored < chunks {
		if time.Now().After(deadline) {
			t.Fatalf("stored %d of %d refills; metrics=%+v", stored.Load(), chunks, c.Snapshot())
		}
		time.Sleep(10 * time.Millisecond)
	}
	if m := c.Snapshot(); m.FillsDropped != 0 || m.FillsStored != chunks {
		t.Fatalf("metrics=%+v", m)
	}
}
