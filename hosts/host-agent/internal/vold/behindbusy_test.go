//go:build linux

package vold

import (
	"context"
	"io"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"path"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/regionalcache"
)

// An L2 node that refuses a burst of pinned writes for now (503 with
// Retry-After, its write slots full) is waited out: the commit still goes
// behind its ack with every block pending, instead of the wave refusing the
// rest after its first refusals and storing them all before the ack. (The
// node is busy for a moment, shorter than its Retry-After: a node busy past
// a block's queue budget sends that block to S3 instead.)
func TestBehindWaitsOutABusyL2(t *testing.T) {
	const blocks = 12
	const busyFor = 500 * time.Millisecond
	var refusals atomic.Int32
	var firstPut atomic.Int64
	var mu sync.Mutex
	objs := map[string][]byte{}
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := path.Base(r.URL.Path)
		switch r.Method {
		case http.MethodPut:
			w.Header().Set(regionalcache.PinCapsHeader, regionalcache.PinCaps)
			firstPut.CompareAndSwap(0, time.Now().UnixNano())
			if time.Since(time.Unix(0, firstPut.Load())) < busyFor {
				refusals.Add(1)
				w.Header().Set("Retry-After", "1")
				http.Error(w, "too many concurrent puts", http.StatusServiceUnavailable)
				return
			}
			b, _ := io.ReadAll(r.Body)
			mu.Lock()
			objs[key] = b
			mu.Unlock()
			w.WriteHeader(http.StatusCreated)
		case http.MethodGet:
			mu.Lock()
			b, ok := objs[key]
			mu.Unlock()
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			_, _ = w.Write(b)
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
	ctx := context.Background()
	r := newBehindRig(t, (blocks+2)*BlockSize)
	r.m.d.cfg.L2 = c
	r.m.d.l2 = newL2Tier(r.m.d.ctx, c)
	if err := r.m.writeAt(ctx, behindTextBytes(rand.New(rand.NewSource(31)), blocks*BlockSize), BlockSize); err != nil {
		t.Fatal(err)
	}
	if _, err := r.m.commitEpoch(ctx, takeEpoch(t, r.m)); err != nil {
		t.Fatal(err)
	}
	if n := len(r.cp.reqs[0].PendingBlocks); n != blocks {
		t.Fatalf("%d of %d blocks behind the ack: a busy L2 refused the rest", n, blocks)
	}
	if refusals.Load() == 0 {
		t.Fatal("the node never refused")
	}
	r.waitIdle(t)
}
