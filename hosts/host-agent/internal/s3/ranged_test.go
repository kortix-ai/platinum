package s3

import (
	"bytes"
	"math/rand"
	"os"
	"path/filepath"
	"testing"
)

// Downloading one object as N concurrent ranges is where a download silently
// CORRUPTS data. An off-by-one in an offset does not fail loudly — it writes the
// wrong bytes into the middle of a sandbox archive, and the atomic rename still
// succeeds, so a corrupted archive is indistinguishable from a good one until
// someone tries to restore it.
//
// WHY RANGED AT ALL: one HTTP stream tops out around 170 MB/s against Scaleway
// regardless of NIC. Measured on prod 2026-08-06, same 2.4 GB object, same host,
// same disk: single-stream ~170 MB/s vs 16 concurrent ranges ~896 MB/s.
// Production unarchives were doing 8.5 GB in 86.9s (98 MB/s), which is most of
// the 45–113s an unarchive costs a waiting user.

// checkSpans asserts the invariants that keep the file intact.
func checkSpans(t *testing.T, size int64, spans [][2]int64) {
	t.Helper()
	if size <= 0 {
		if len(spans) != 0 {
			t.Fatalf("size %d produced %d spans, want none", size, len(spans))
		}
		return
	}
	if len(spans) == 0 {
		t.Fatalf("size %d produced NO spans — the file would be left as zeros", size)
	}
	if spans[0][0] != 0 {
		t.Fatalf("first span starts at %d, want 0 — the head of the file would be zeros", spans[0][0])
	}
	var covered int64
	for i, sp := range spans {
		start, end := sp[0], sp[1]
		if end < start {
			t.Fatalf("span %d is inverted: %d-%d", i, start, end)
		}
		if end > size-1 {
			t.Fatalf("span %d ends at %d, past the object end %d", i, end, size-1)
		}
		if i > 0 {
			prevEnd := spans[i-1][1]
			if start != prevEnd+1 {
				t.Fatalf("span %d starts at %d but previous ended at %d — %s", i, start, prevEnd,
					map[bool]string{true: "OVERLAP (bytes written twice)", false: "GAP (bytes left as zeros)"}[start <= prevEnd])
			}
		}
		covered += end - start + 1
	}
	if last := spans[len(spans)-1][1]; last != size-1 {
		t.Fatalf("last span ends at %d, want %d — the tail would be zeros", last, size-1)
	}
	if covered != size {
		t.Fatalf("spans cover %d bytes, object is %d", covered, size)
	}
}

func TestRangesFor_CoversExactlyAndContiguously(t *testing.T) {
	sizes := []int64{
		1, 2, 15, 16, 17,
		1 << 20,                  // 1 MiB
		64<<20 + 1,               // just past the ranged threshold
		2*1024*1024*1024 + 12345, // ~2 GB, the measured archive size, deliberately not divisible
		8*1024*1024*1024 + 1,     // 8 GB+1, the production unarchive size
	}
	for _, size := range sizes {
		for _, parts := range []int64{1, 2, 3, 16, 64, 1000} {
			checkSpans(t, size, rangesFor(size, parts))
		}
	}
}

func TestRangesFor_NeverMoreThanRequested(t *testing.T) {
	// More goroutines than asked for means more concurrent GETs than the NIC
	// budget allows — the 2026-07-21 archive storm was uncapped archive
	// concurrency saturating the NIC.
	for _, size := range []int64{1, 1 << 20, 3*1024*1024*1024 + 7} {
		for _, parts := range []int64{1, 4, 16, 64} {
			if got := int64(len(rangesFor(size, parts))); got > parts {
				t.Fatalf("size %d parts %d produced %d spans", size, parts, got)
			}
		}
	}
}

func TestRangesFor_DegenerateInputs(t *testing.T) {
	if got := rangesFor(0, 16); got != nil {
		t.Fatalf("size 0 → %v, want nil", got)
	}
	if got := rangesFor(-5, 16); got != nil {
		t.Fatalf("negative size → %v, want nil", got)
	}
	// parts < 1 must not divide by zero or spin; it degrades to one whole range.
	for _, parts := range []int64{0, -1} {
		got := rangesFor(100, parts)
		if len(got) != 1 || got[0] != [2]int64{0, 99} {
			t.Fatalf("parts %d → %v, want one span 0-99", parts, got)
		}
	}
}

// The end-to-end property: writing every span through sectionWriter must
// reproduce the source bytes EXACTLY. This is the test that would catch a
// corrupting offset bug.
func TestSectionWriter_ReassemblesTheObjectByteForByte(t *testing.T) {
	for _, size := range []int64{1, 1023, 4096, 100_003} {
		src := make([]byte, size)
		rand.New(rand.NewSource(size)).Read(src)

		path := filepath.Join(t.TempDir(), "out.bin")
		f, err := os.Create(path)
		if err != nil {
			t.Fatal(err)
		}
		if err := f.Truncate(size); err != nil {
			t.Fatal(err)
		}
		spans := rangesFor(size, 16)
		checkSpans(t, size, spans)
		// Deliberately write the spans OUT OF ORDER: the real download fans out
		// concurrently, so correctness must not depend on arrival order.
		for i := len(spans) - 1; i >= 0; i-- {
			start, end := spans[i][0], spans[i][1]
			w := &sectionWriter{f: f, off: start}
			if _, err := w.Write(src[start : end+1]); err != nil {
				t.Fatal(err)
			}
		}
		if err := f.Close(); err != nil {
			t.Fatal(err)
		}
		got, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got, src) {
			t.Fatalf("size %d: reassembled file differs from source", size)
		}
	}
}

func TestSectionWriter_AdvancesAcrossMultipleWrites(t *testing.T) {
	// io.Copy calls Write repeatedly with whatever chunk size it likes; the
	// offset must advance, or every chunk overwrites the first one.
	path := filepath.Join(t.TempDir(), "out.bin")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(6); err != nil {
		t.Fatal(err)
	}
	w := &sectionWriter{f: f, off: 0}
	for _, part := range [][]byte{[]byte("ab"), []byte("cd"), []byte("ef")} {
		if _, err := w.Write(part); err != nil {
			t.Fatal(err)
		}
	}
	f.Close()
	got, _ := os.ReadFile(path)
	if string(got) != "abcdef" {
		t.Fatalf("got %q, want %q", got, "abcdef")
	}
}

func TestRangedThresholdIsSaneRelativeToParallelism(t *testing.T) {
	// Splitting a small object into 16 round-trips costs more than it buys.
	if rangedMinBytes < 16<<20 {
		t.Fatalf("rangedMinBytes %d is too small to be worth %d round-trips", rangedMinBytes, rangedParallelism)
	}
	// And 16, not 64, on purpose: unarchive runs behind heavyOpsGate=2, so
	// 16-wide is already up to 32 in-flight GETs per host while the CAS
	// materializer may separately run 64-wide on the same NIC.
	if rangedParallelism > 16 {
		t.Fatalf("rangedParallelism %d exceeds the NIC budget that the 2026-07-21 archive storm established", rangedParallelism)
	}
}
