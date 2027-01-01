package regionalcache

import (
	"context"
	"crypto/rand"
	"fmt"
	"net/http/httptest"
	"testing"
	"time"
)

// A node whose pin table is full sends a pinned write to S3 at once, instead
// of having it wait out a busy node. The node stays in use: ordinary fills
// and the pins of the next blocks are not held back by the refusals.
func TestAFullPinTableRefusesAPinnedWriteAtOnce(t *testing.T) {
	store := newTestStore(t, 16<<20, 2<<20, nil)
	srv, err := NewServer(ServerConfig{Store: store, BearerToken: testCacheToken, MaxConcurrentData: 8, MaxConcurrentGets: 4, MaxConcurrentPuts: 4, LegacyStaticMode: true})
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewTLSServer(srv.Handler())
	defer ts.Close()
	c := newTestClient(t, Config{Endpoints: []Endpoint{{URL: ts.URL}}, BearerToken: testCacheToken, HostID: "host_a", Class: VolCacheClass, HTTPClient: ts.Client()})
	ctx := context.Background()
	put := func() (string, error) {
		b := make([]byte, 1<<20)
		_, _ = rand.Read(b)
		_, err := c.PutPinned(ctx, storeTestSHA(b), b, time.Now().Add(time.Hour))
		return storeTestSHA(b), err
	}
	first, err := put()
	if err != nil {
		t.Fatal(err)
	}
	for n := 1; store.PinAs(storeTestSHA([]byte(fmt.Sprint(n))), "host_b", time.Now().Add(time.Hour)) == nil; n++ {
	}
	for i := range 2 * c.openAfter {
		start := time.Now()
		if _, err := put(); err == nil {
			t.Fatal("a pin past the table's limit was accepted")
		}
		if el := time.Since(start); el > 500*time.Millisecond {
			t.Fatalf("refusal %d took %v, want at once", i+1, el)
		}
	}
	b := []byte("a template chunk")
	if err := c.PutProducer(ctx, storeTestSHA(b), b); err != nil {
		t.Fatalf("an ordinary fill of a node with a full pin table: %v", err)
	}
	store.UnpinAs(first, "host_a")
	if _, err := put(); err != nil {
		t.Fatalf("a pin after one was let go: %v", err)
	}
}
