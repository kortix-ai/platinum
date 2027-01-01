package volimg

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/monoclock"
	pts3 "github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
)

// hungStore is a store over a bucket that holds PUTs open, with a short
// putDeadlineBase and hedging off, so every round is one request.
func hungStore(t *testing.T) (*S3Store, *throttlingS3) {
	t.Helper()
	old := putDeadlineBase
	putDeadlineBase = time.Second
	t.Cleanup(func() { putDeadlineBase = old })
	st, f := newThrottlingStore(t)
	st.quietUntil.Store(monoclock.Now() + int64(time.Hour))
	return st, f
}

// The per-request deadline scales with the body: a large object is never cut
// before it could finish at putDeadlineRate.
func TestPutDeadlineScalesWithTheBody(t *testing.T) {
	if d := putDeadline(0); d != putDeadlineBase {
		t.Fatalf("putDeadline(0) = %s, want %s", d, putDeadlineBase)
	}
	if d, want := putDeadline(64<<20), putDeadlineBase+64*time.Second; d != want {
		t.Fatalf("putDeadline(64 MiB) = %s, want %s", d, want)
	}
}

// A map segment PUT the bucket never answers, through every short round and
// the first deadline round (2026-12-03: one hung ~70 s, then a 500): the
// request is cut at its deadline and the next round lands, well inside the
// RPO, where the deadline round used to wait putTimeout.
func TestPutCutsAHungRequestAndTheRetryLands(t *testing.T) {
	st, f := hungStore(t)
	f.hangPuts.Store(putShortRounds + 1)
	start := time.Now()
	if _, _, err := st.PutMeta(context.Background(), KindMaps, "org", []byte("map segment")); err != nil {
		t.Fatalf("PutMeta after a hung request: %v", err)
	}
	if d := time.Since(start); d >= putTimeout/2 {
		t.Fatalf("PutMeta took %s, the hung request was not cut at its deadline", d)
	}
	if n := f.puts.Load(); n != putShortRounds+2 {
		t.Fatalf("PUT requests = %d, want %d (the hung rounds, then the one that landed)", n, putShortRounds+2)
	}
	if b, err := st.GetMeta(context.Background(), KindMaps, "org", Sum([]byte("map segment")).String()); err != nil || string(b) != "map segment" {
		t.Fatalf("GetMeta = %q, %v", b, err)
	}
}

// A bucket that answers no PUT at all: the PUT fails as stalled after
// pts3.ServerRounds bounded rounds, and the caller (the commit) sees it.
func TestPutHungEveryRoundFails(t *testing.T) {
	st, f := hungStore(t)
	f.hangPuts.Store(-1)
	start := time.Now()
	_, _, err := st.PutMeta(context.Background(), KindMaps, "org", []byte("map segment"))
	if !errors.Is(err, errPutStalled) {
		t.Fatalf("PutMeta = %v, want a stall", err)
	}
	if n := f.puts.Load(); n != pts3.ServerRounds {
		t.Fatalf("PUT requests = %d, want %d", n, pts3.ServerRounds)
	}
	if d := time.Since(start); d >= putTimeout {
		t.Fatalf("PutMeta gave up after %s, past putTimeout", d)
	}
}
