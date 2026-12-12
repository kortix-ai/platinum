//go:build linux

package vold

import (
	"context"
	"encoding/binary"
	"net/http"
	"net/http/httptest"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/regionalcache"
)

// shaStore is a BlockStore that keeps only which blocks it holds, for
// commits too large to keep in memory.
type shaStore struct {
	mu   sync.Mutex
	m    map[string]bool
	puts atomic.Int64
}

func (s *shaStore) Get(context.Context, string, string) ([]byte, error) {
	return nil, os.ErrNotExist
}

func (s *shaStore) Put(_ context.Context, org string, raw []byte) (string, bool, error) {
	s.puts.Add(1)
	h := sum(raw).String()
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.m[org+"/"+h] {
		return h, false, nil
	}
	s.m[org+"/"+h] = true
	return h, true, nil
}

func (s *shaStore) Has(_ context.Context, org, sha string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.m[org+"/"+sha], nil
}

// A format 1 fast ack against an L2 node that refuses every pinned write
// for now (503, Retry-After) stores the commit at about S3's speed: each
// block waits at most the client's queue budget, and once the wave's
// refusals outnumber its pins the rest go to S3 without asking. Before,
// each of the 64 workers spent its block's whole 15 s budget waiting, and a
// 2,000-block commit took about 8 minutes.
func TestFastAckFormat1AgainstARefusingL2RunsAtS3Speed(t *testing.T) {
	const blocks = 2000
	var pinPuts atomic.Int64
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodPut:
			pinPuts.Add(1)
			w.Header().Set(regionalcache.PinCapsHeader, regionalcache.PinCaps)
			w.Header().Set("Retry-After", "1")
			http.Error(w, "too many concurrent puts", http.StatusServiceUnavailable)
		case http.MethodGet, http.MethodHead:
			w.WriteHeader(http.StatusNotFound)
		default:
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	defer ts.Close()
	c, err := regionalcache.NewClient(regionalcache.Config{Endpoints: []regionalcache.Endpoint{{URL: ts.URL}}, BearerToken: "test", HostID: "host_a", Class: regionalcache.VolCacheClass})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()

	m, cp, _ := newFastMount(t, (blocks+1)*BlockSize, false)
	store := &shaStore{m: map[string]bool{}}
	m.d.cfg.Store = store
	m.d.cfg.Parallelism = 64
	m.d.cfg.L2 = c
	m.d.l2 = newL2Tier(m.d.ctx, c)
	m.d.l1.SetMax(256 << 20) // the composed blocks do not all stay on disk
	m.st.Policy.L2, m.st.Policy.FastAck = true, true
	ctx := context.Background()

	// One unit per block: every block distinct, the overlay small.
	unit := make([]byte, UnitSize)
	for b := int64(0); b < blocks; b++ {
		binary.LittleEndian.PutUint64(unit, uint64(b)+1)
		if err := m.writeAt(ctx, unit, b*BlockSize); err != nil {
			t.Fatal(err)
		}
	}
	start := time.Now()
	if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
	took := time.Since(start)
	if n := len(cp.reqs[len(cp.reqs)-1].PendingBlocks); n != 0 {
		t.Fatalf("%d blocks fast-acked on a node refusing every write", n)
	}
	if n := len(store.m); n != blocks {
		t.Fatalf("%d of %d blocks stored before the ack", n, blocks)
	}
	// The wave gave up after its first refusals: a few rounds of the 64
	// workers asked the node, not every block.
	if n := pinPuts.Load(); n > 8*64 {
		t.Fatalf("%d pinned writes sent for %d blocks: the wave never gave up", n, blocks)
	}
	if took > 60*time.Second {
		t.Fatalf("commit took %v against a refusing L2: want about S3's speed", took)
	}
	t.Logf("%d blocks in %v, %d pinned writes asked", blocks, took, pinPuts.Load())
	if got := m.behind.reserved.Load(); got != 0 {
		t.Fatalf("%d bytes of unsaved room still reserved after the commit", got)
	}
}
