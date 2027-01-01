package metad

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestByteSemBoundsAndOrder(t *testing.T) {
	b := newByteSem(10)
	ctx := context.Background()
	if !b.acquire(ctx, 6, time.Second) || !b.acquire(ctx, 4, time.Second) {
		t.Fatal("room for 10 refused")
	}
	// full: a waiter times out and leaves nothing behind
	if b.acquire(ctx, 1, 20*time.Millisecond) {
		t.Fatal("acquired past the bound")
	}
	if st := b.stats(); st["used"] != 10 || st["waiting"] != 0 {
		t.Fatalf("after a timeout: %v", st)
	}
	// a small waiter queued behind a big one does not pass it, even when
	// it would fit: arrival order (the big one is never starved)
	var granted atomic.Int64
	var wg sync.WaitGroup
	for _, n := range []int64{8, 1} {
		wg.Add(1)
		go func(n int64) {
			defer wg.Done()
			if !b.acquire(ctx, n, 5*time.Second) {
				t.Error("waiter gave up")
				return
			}
			granted.Add(n)
		}(n)
		time.Sleep(20 * time.Millisecond) // queue in this order
	}
	b.release(4) // 6 used: the 1 would fit, but it is behind the 8
	time.Sleep(30 * time.Millisecond)
	if g := granted.Load(); g != 0 {
		t.Fatalf("granted %d bytes past a waiter queued first", g)
	}
	b.release(6)
	wg.Wait()
	if granted.Load() != 9 {
		t.Fatalf("granted %d, want both waiters (9)", granted.Load())
	}
	if st := b.stats(); st["used"] != 9 || st["peak"] > 10 {
		t.Fatalf("end: %v", st)
	}
	// a cancelled waiter returns at once
	cctx, cancel := context.WithCancel(ctx)
	cancel()
	if b.acquire(cctx, 5, time.Minute) {
		t.Fatal("cancelled waiter acquired")
	}
}

// TestChunkPutAdmission: with S3 slow, the bytes of chunk PUTs metad holds
// never pass putAdmit's bound, however many a client sends at once, and every
// PUT is still stored (it waits, it is not refused).
func TestChunkPutAdmission(t *testing.T) {
	old := putAdmit
	putAdmit = newByteSem(8 << 20)
	t.Cleanup(func() { putAdmit = old })
	f, url := newFakeS3(t)
	f.putDelay = 50 * time.Millisecond
	e := newEnv(t, func(c *Config) {
		c.S3Endpoint, c.S3Region, c.S3Bucket, c.S3Prefix = url, "fr-par", "bkt", "t/"
		c.S3Access, c.S3Secret = "AK", "SK"
		c.Durability = "s3"
	})
	cs := e.s.chunks
	const n = 64
	var wg sync.WaitGroup
	var bad atomic.Int64
	var peak atomic.Int64
	stop := make(chan struct{})
	go func() {
		for {
			select {
			case <-stop:
				return
			default:
			}
			if u := putAdmit.stats()["used"]; u > peak.Load() {
				peak.Store(u)
			}
			time.Sleep(time.Millisecond)
		}
	}()
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			b := randChunk(1 << 20)
			h := sha256.Sum256(b)
			sha := hex.EncodeToString(h[:])
			if st := chunkReq(t, e.http, "PUT", "/chunk/"+sha, "", b); st != http.StatusOK || !cs.Has(sha) {
				bad.Add(1)
			}
		}()
	}
	wg.Wait()
	close(stop)
	if bad.Load() != 0 {
		t.Fatalf("%d of %d PUTs not stored", bad.Load(), n)
	}
	st := putAdmit.stats()
	if st["peak"] > 8<<20 || peak.Load() > 8<<20 {
		t.Fatalf("held %d bytes, bound %d", st["peak"], 8<<20)
	}
	if st["waits"] == 0 {
		t.Fatalf("no PUT waited: the bound was never reached (%v)", st)
	}
	if st["used"] != 0 {
		t.Fatalf("bytes still held after every PUT was answered: %v", st)
	}
}
