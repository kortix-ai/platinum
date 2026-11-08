package vold

import (
	"context"
	"fmt"
	"log"
	"strings"
	"sync"
	"time"
)

// openTiming times the steps of one Open for its [perf] line: the open gate,
// the image (a fresh open) or the state (a reopen), the device, the rest.
// A boot waits for every open of its mounts before the VM can start, so this
// is the volume daemon's share of a create's critical path.
type openTiming struct {
	mu       sync.Mutex
	t0, last time.Time
	b        strings.Builder
}

func newOpenTiming() *openTiming {
	now := time.Now()
	return &openTiming{t0: now, last: now}
}

func (t *openTiming) mark(step string) {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	now := time.Now()
	fmt.Fprintf(&t.b, " %s=%dms", step, now.Sub(t.last).Milliseconds())
	t.last = now
}

func (t *openTiming) log(key string, err error) {
	if t == nil {
		return
	}
	t.mark("publish")
	t.mu.Lock()
	defer t.mu.Unlock()
	res := "ok"
	if err != nil {
		res = "err"
	}
	log.Printf("[perf] vold open %s%s total=%dms result=%s", key, t.b.String(), time.Since(t.t0).Milliseconds(), res)
}

type openTimingKey struct{}

func withOpenTiming(ctx context.Context, t *openTiming) context.Context {
	return context.WithValue(ctx, openTimingKey{}, t)
}

// openTimingFrom is the Open's timing, or nil (every method takes nil).
func openTimingFrom(ctx context.Context) *openTiming {
	t, _ := ctx.Value(openTimingKey{}).(*openTiming)
	return t
}
