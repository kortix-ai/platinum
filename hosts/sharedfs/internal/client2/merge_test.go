package client2

import (
	"bytes"
	"fmt"
	"sync"
	"testing"
)

// Eight writers on two mounts fill one grown file in 64 KiB stripes, so
// every chunk holds every writer's bytes. Publishes run in the background
// while they write and at each close: every stripe ends up as its writer
// wrote it, on every mount, and no publish was ever refused.
func TestStripedWritersAcrossMountsKeepEveryStripe(t *testing.T) {
	a, b, mk := realPair(t, nil)
	const (
		size   = 24 * cs
		stripe = 64 << 10
		n      = 8
	)
	ino := create(t, a, "big")
	f, errno := a.OpenIno(ino, true)
	if errno != 0 {
		t.Fatal(errno)
	}
	if errno := f.Truncate(size); errno != 0 {
		t.Fatal(errno)
	}
	if errno := f.Close(); errno != 0 {
		t.Fatal(errno)
	}
	waitFor(t, func() bool { return int64(len(readAll(t, b, "big"))) == size })
	want := rnd(int(size))
	var wg sync.WaitGroup
	errs := make(chan error, n)
	for w := 0; w < n; w++ {
		m := a
		if w%2 == 1 {
			m = b
		}
		wg.Add(1)
		go func(w int, m *Client) {
			defer wg.Done()
			h, errno := m.OpenIno(ino, true)
			if errno != 0 {
				errs <- fmt.Errorf("w%d open: %v", w, errno)
				return
			}
			for s := int64(w); s < size/stripe; s += n {
				if errno := h.WriteAt(want[s*stripe:(s+1)*stripe], s*stripe); errno != 0 {
					errs <- fmt.Errorf("w%d write: %v", w, errno)
					return
				}
			}
			if errno := h.Close(); errno != 0 {
				errs <- fmt.Errorf("w%d close: %v", w, errno)
			}
		}(w, m)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
	for _, c := range []*Client{mk("c"), a, b} {
		waitFor(t, func() bool { return bytes.Equal(readAll(t, c, "big"), want) })
	}
	for _, c := range []*Client{a, b} {
		if c.stats.merges.Load() == 0 || c.stats.patchStale.Load() != 0 {
			t.Fatalf("merges %d, refused %d", c.stats.merges.Load(), c.stats.patchStale.Load())
		}
	}
}
