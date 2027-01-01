package vold

import (
	"bytes"
	"context"
	"testing"
	"time"
)

// slowL2 answers like memL2, after delay; with block set it instead holds
// every Get until its context ends and reports that on canceled.
type slowL2 struct {
	*memL2
	delay    time.Duration
	block    bool
	canceled chan struct{}
}

func (l *slowL2) Get(ctx context.Context, key string) ([]byte, error) {
	if l.block {
		<-ctx.Done()
		close(l.canceled)
		return nil, ctx.Err()
	}
	select {
	case <-time.After(l.delay):
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	return l.memL2.Get(ctx, key)
}

func newHedgeTier(t *testing.T, l2 L2) *l2Tier {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	tr := newL2Tier(ctx, l2)
	tr.hedge = 5 * time.Millisecond
	return tr
}

// An L2 hit slower than the hedge delay wins, and the S3 GET hedged in
// behind it is canceled rather than run to the end. The caller's context is
// detached, as L1's fetch is, so nothing else would stop it.
func TestL2HitCancelsTheS3Hedge(t *testing.T) {
	raw := bytes.Repeat([]byte{7}, BlockSize)
	sha := sum(raw).String()
	l2 := &slowL2{memL2: &memL2{m: map[string][]byte{}}, delay: 60 * time.Millisecond}
	tr := newHedgeTier(t, l2)
	if _, err := tr.putPinned(context.Background(), "org", sha, raw, time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	started, canceled := make(chan struct{}), make(chan struct{})
	s3 := func(ctx context.Context) ([]byte, error) {
		close(started)
		<-ctx.Done()
		close(canceled)
		return nil, ctx.Err()
	}
	got, _, err := tr.readThrough(context.WithoutCancel(context.Background()), "org", sha, s3)
	if err != nil || !bytes.Equal(got, raw) {
		t.Fatalf("readThrough = %d bytes, %v", len(got), err)
	}
	select {
	case <-started:
	default:
		t.Fatal("the S3 hedge never started; the L2 was not slower than the hedge")
	}
	select {
	case <-canceled:
	case <-time.After(5 * time.Second):
		t.Fatal("the losing S3 GET was not canceled")
	}
	if tr.hits.Load() != 1 || tr.hedged.Load() != 1 {
		t.Fatalf("hits=%d hedged=%d, want 1 and 1", tr.hits.Load(), tr.hedged.Load())
	}
}

// S3 winning cancels the L2 read still waiting.
func TestS3WinCancelsTheL2Read(t *testing.T) {
	raw := bytes.Repeat([]byte{9}, BlockSize)
	sha := sum(raw).String()
	l2 := &slowL2{memL2: &memL2{m: map[string][]byte{}}, block: true, canceled: make(chan struct{})}
	tr := newHedgeTier(t, l2)
	s3 := func(context.Context) ([]byte, error) { return raw, nil }
	got, _, err := tr.readThrough(context.WithoutCancel(context.Background()), "org", sha, s3)
	if err != nil || !bytes.Equal(got, raw) {
		t.Fatalf("readThrough = %d bytes, %v", len(got), err)
	}
	select {
	case <-l2.canceled:
	case <-time.After(5 * time.Second):
		t.Fatal("the losing L2 read was not canceled")
	}
	if tr.hedgeWins.Load() != 1 {
		t.Fatalf("hedgeWins = %d, want 1", tr.hedgeWins.Load())
	}
}
