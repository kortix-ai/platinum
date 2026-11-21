package client2

import (
	"context"
	"errors"
	"testing"
	"time"
)

// TestProgressCtx: an upload's context outlives ReqTimeout while this
// client's chunk PUTs keep succeeding, and ends once none has for
// ReqTimeout.
func TestProgressCtx(t *testing.T) {
	c := &Client{cfg: Config{ReqTimeout: 200 * time.Millisecond}, st: &store{}}
	ctx, stop := c.progressCtx()
	defer stop()
	for end := time.Now().Add(600 * time.Millisecond); time.Now().Before(end); time.Sleep(50 * time.Millisecond) {
		c.st.lastPut.Store(time.Now().UnixNano())
		if ctx.Err() != nil {
			t.Fatal("ended while PUTs were succeeding")
		}
	}
	select {
	case <-ctx.Done():
	case <-time.After(time.Second):
		t.Fatal("did not end after PUTs stopped")
	}
	if !errors.Is(context.Cause(ctx), context.DeadlineExceeded) {
		t.Fatalf("cause %v", context.Cause(ctx))
	}
}
