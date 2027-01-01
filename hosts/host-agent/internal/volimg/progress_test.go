package volimg

import (
	"context"
	"sync/atomic"
	"testing"
)

// Every S3 request that gets its answer reports progress under
// WithProgress, a missing key included; one that fails does not.
func TestStoreReportsProgress(t *testing.T) {
	st, fake := newFakeStore(t)
	var n atomic.Int64
	ctx := WithProgress(context.Background(), func() { n.Add(1) })
	step := func(what string, want int64, f func() error) {
		t.Helper()
		before := n.Load()
		if err := f(); err != nil && want > 0 {
			t.Fatalf("%s: %v", what, err)
		}
		if got := n.Load() - before; got != want {
			t.Fatalf("%s reported progress %d time(s), want %d", what, got, want)
		}
	}
	step("put", 1, func() error { return st.PutFile(ctx, "a", []byte("hello")) })
	step("get", 1, func() error { _, err := st.GetFile(ctx, "a"); return err })
	step("stat", 1, func() error { _, _, err := st.stat(ctx, st.key("a")); return err })
	step("missing get", 1, func() error { _, _ = st.GetFile(ctx, "nope"); return nil })
	fake.stallGets.Store(1 << 20)
	cctx, cancel := context.WithCancel(ctx)
	cancel()
	step("failed get", 0, func() error { _, _ = st.GetFile(cctx, "a"); return nil })
}
