//go:build linux

package vold

import (
	"context"
	"strings"
	"testing"
	"time"
)

// A read that waits for its block counts, by the tier that filled it; a read
// L1 serves does not, and neither does anything after the window closes.
func TestColdReadWindow(t *testing.T) {
	win := coldReadWindow
	coldReadWindow = 400 * time.Millisecond
	t.Cleanup(func() { coldReadWindow = win })

	st := newLatStore(time.Millisecond, 64)
	m, _, data := traceMount(t, 32, st, st.putter())
	m.d.l2 = newL2Tier(m.d.ctx, &memL2{m: map[string][]byte{}})
	m.st.Policy.L2 = true
	base := m.ls.Load().base
	if err := m.d.l2.put(context.Background(), m.st.OrgID, base.Blocks[9].String(), data[9]); err != nil {
		t.Fatal(err)
	}

	readBlockOf(t, m, 0) // S3
	readBlockOf(t, m, 0) // an L1 hit: not counted
	readBlockOf(t, m, 9) // L2
	c := &m.cold
	c.mu.Lock()
	reads, l2, s3 := c.reads, c.l2, c.s3
	c.mu.Unlock()
	if reads != 2 || l2 != 1 || s3 != 1 {
		t.Fatalf("reads=%d l2=%d s3=%d, want 2, 1, 1", reads, l2, s3)
	}

	waitTrace(t, "the window to close", func() bool { return c.state.Load() == coldOver })
	readBlockOf(t, m, 20) // a cold read after the window
	if n := m.coldReads.Load(); n != 3 {
		t.Fatalf("%d cold reads on the mount, want 3", n)
	}
	c.mu.Lock()
	reads = c.reads
	c.mu.Unlock()
	if reads != 2 {
		t.Fatalf("%d reads measured, want 2: the window is over", reads)
	}
}

// Percentiles come from the histogram, within a bucket of the true value.
func TestColdReadLine(t *testing.T) {
	var c coldWindow
	for range 99 {
		c.add(time.Millisecond, true, true)
	}
	c.add(time.Second, true, false)
	line := c.line()
	for _, want := range []string{"reads=100 ", "p50_ms=1.0 ", "p95_ms=1.0 ", "max_ms=1000.0 ", "l2=99 s3=1 ", "hist=1024:99,1048576:1"} {
		if !strings.Contains(line, want) {
			t.Errorf("%q missing %q", line, want)
		}
	}
}
