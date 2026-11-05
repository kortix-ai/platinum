package vold

import (
	"bytes"
	"context"
	"fmt"
	"strings"
	"testing"
	"time"
)

// A limit lowered under a full cache frees at most passMax per eviction, so a
// cache far over its limit never unlinks in one burst.
func TestL1SizeEvictionIsBoundedPerPass(t *testing.T) {
	l, err := NewL1(t.TempDir(), 0)
	if err != nil {
		t.Fatal(err)
	}
	raw := bytes.Repeat([]byte{1}, 4096)
	for i := 0; i < 20; i++ {
		if err := l.InsertDurable("org", strings.Repeat(fmt.Sprintf("%02x", i), 32), raw); err != nil {
			t.Fatal(err)
		}
	}
	l.passMax.Store(3 * 4096)
	l.SetMax(5 * 4096)
	l.maybeEvict()
	if got := l.Bytes(); got != 17*4096 {
		t.Fatalf("one pass left %d blocks, want 17", got/4096)
	}
	for i := 0; i < 10; i++ {
		l.maybeEvict()
	}
	if got := l.Bytes(); got > 5*4096 {
		t.Fatalf("passes did not converge to the limit: %d blocks", got/4096)
	}
}

// A derived limit is asked for once the start scan is done, and again with
// the first flag cleared.
func TestL1DeriveMaxLoopAsksAfterScan(t *testing.T) {
	l, err := NewL1(t.TempDir(), 0)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	got := make(chan bool, 4)
	go l.deriveMaxLoop(ctx, func(_ int64, first bool) int64 { got <- first; return 1 << 30 })
	select {
	case first := <-got:
		if !first {
			t.Fatal("first answer not flagged first")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("limit never derived")
	}
	deadline := time.Now().Add(5 * time.Second)
	for l.Max() != 1<<30 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if l.Max() != 1<<30 {
		t.Fatalf("limit %d not applied", l.Max())
	}
}
