//go:build linux

package vold

import (
	"bytes"
	"testing"
	"time"
)

// A format 2 mount with no boot trace prefetches its whole image when it is
// small, and the guest's reads of it are hits; one whose trace has nothing
// stable yet does the same. A large image gets its metadata only, and a
// mount whose policy prewarms leaves it to the prewarm.
func TestOpenPrefetchWithoutTrace(t *testing.T) {
	for _, tc := range []struct {
		name   string
		trace  bool // a local trace of one recorded mount
		whole  int  // openWholeBlocks
		policy bool // Policy.Prewarm
		want   int64
	}{
		{"no trace", false, 1024, false, 24},
		{"nothing stable", true, 1024, false, 24},
		{"large image", false, 8, false, 1}, // not ext4: block 0 only
		{"policy prewarms", false, 1024, true, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			old := openWholeBlocks
			openWholeBlocks = tc.whole
			t.Cleanup(func() { openWholeBlocks = old })
			st := newLatStore(time.Millisecond, 64)
			m, _, data := traceMount(t, 24, st, st.putter())
			m.st.Policy.Format = FormatChunked
			m.st.Policy.Prewarm = tc.policy
			if tc.trace {
				m.d.putLocalTrace(m.st.MountedCommit.ImageSha, encodeTrace(bootTraceDoc{Entries: []traceEntry{{Blk: 3, Seen: 1}, {Blk: 9, Seen: 1}}}))
			}
			m.startBootTrace()
			waitTrace(t, "the prefetch", func() bool { return st.gets.Load() >= tc.want })
			m.trace.wg.Wait()
			if n := st.gets.Load(); n != tc.want {
				t.Fatalf("%d store reads, want %d", n, tc.want)
			}
			for b := range int64(24) {
				if got := readBlockOf(t, m, b); !bytes.Equal(got, data[b][8192:8192+4096]) {
					t.Fatalf("block %d reads wrong bytes", b)
				}
			}
			// The rest are read on demand (and by the stream readahead).
			if cold := m.coldReads.Load(); (tc.want == 24) != (cold == 0) {
				t.Fatalf("%d cold reads after a prefetch of %d blocks", cold, tc.want)
			}
		})
	}
}
