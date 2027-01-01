package metad

import (
	"context"
	"sync"
	"time"
)

// Admission of chunk PUTs, and the S3 requests the upload makes.
//
// A chunk PUT holds its body in this process from the moment it is read
// until it is answered, and with -durability s3 it is answered only once S3
// holds the chunk: what metad holds grows with the PUTs every client keeps in
// flight (putWidth each) times the number of writing clients. putAdmit bounds
// those bytes for the whole process: a PUT past the bound waits, before its
// body is read, until earlier ones are answered, so a client that sends more
// only waits longer (its TCP window fills), and memory stays bounded.
//
// A replica PUT from the peer metad is not admitted here: the peer holds an
// admitted PUT while it waits on this one, and two full peers waiting on each
// other would never move.
//
// s3PutSlots bounds the object PUTs (packs and recipes) the upload has in
// flight across every org store. Each takes a connection; past it they wait
// their turn.

const (
	// putAdmitMax: chunk bytes in admitted PUTs, process-wide. 1 GiB is
	// four clients writing at full width (putWidth 256 x 1 MiB) and, with
	// S3 PUTs of 100 ms, ~10 GB/s of acks: it binds on memory, never on a
	// host's rate.
	putAdmitMax = 1 << 30
	// putAdmitWait: how long a PUT waits for room before it is answered
	// 503 (the client sends it again, as after a restart).
	putAdmitWait = 60 * time.Second
	// s3PutSlots: object PUTs the upload keeps in flight, process-wide.
	s3PutSlots = 512
)

var (
	putAdmit  = newByteSem(putAdmitMax)
	s3PutSlot = make(chan struct{}, s3PutSlots)
)

// byteSem is a weighted semaphore over bytes, granted in arrival order (a
// large request is not starved by small ones behind it).
type byteSem struct {
	mu    sync.Mutex
	max   int64
	used  int64
	queue []*bsWaiter
	peak  int64
	waits int64
}

type bsWaiter struct {
	n     int64
	ready chan struct{}
}

func newByteSem(max int64) *byteSem { return &byteSem{max: max} }

// acquire takes n bytes (n > max is taken as max: it waits for an idle
// process), or returns false when ctx ends or wait passes first.
func (b *byteSem) acquire(ctx context.Context, n int64, wait time.Duration) bool {
	n = min(max(n, 1), b.max)
	b.mu.Lock()
	if len(b.queue) == 0 && b.used+n <= b.max {
		b.used += n
		b.peak = max(b.peak, b.used)
		b.mu.Unlock()
		return true
	}
	w := &bsWaiter{n: n, ready: make(chan struct{})}
	b.queue = append(b.queue, w)
	b.waits++
	b.mu.Unlock()
	t := time.NewTimer(wait)
	defer t.Stop()
	select {
	case <-w.ready:
		return true
	case <-ctx.Done():
	case <-t.C:
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	select {
	case <-w.ready: // granted as it gave up: keep it
		return true
	default:
	}
	for i, q := range b.queue {
		if q == w {
			b.queue = append(b.queue[:i], b.queue[i+1:]...)
			break
		}
	}
	b.grantLocked() // it may have held up smaller ones behind it
	return false
}

func (b *byteSem) release(n int64) {
	n = min(max(n, 1), b.max)
	b.mu.Lock()
	defer b.mu.Unlock()
	b.used -= n
	b.grantLocked()
}

func (b *byteSem) grantLocked() {
	for len(b.queue) > 0 && b.used+b.queue[0].n <= b.max {
		w := b.queue[0]
		b.queue = b.queue[1:]
		b.used += w.n
		b.peak = max(b.peak, b.used)
		close(w.ready)
	}
}

func (b *byteSem) stats() map[string]int64 {
	b.mu.Lock()
	defer b.mu.Unlock()
	return map[string]int64{"used": b.used, "peak": b.peak, "waiting": int64(len(b.queue)), "waits": b.waits, "max": b.max}
}
