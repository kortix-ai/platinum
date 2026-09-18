package fs

import (
	"bytes"
	"testing"
)

func TestWriteAtOverwrite(t *testing.T) {
	buf := []byte("hello world")
	buf = writeAt(buf, []byte("WORLD"), 6)
	if string(buf) != "hello WORLD" {
		t.Errorf("got %q", buf)
	}
	if len(buf) != 11 {
		t.Errorf("an in-place overwrite must not change the length: %d", len(buf))
	}
}

func TestWriteAtExtend(t *testing.T) {
	buf := writeAt([]byte("abc"), []byte("de"), 3)
	if string(buf) != "abcde" {
		t.Errorf("got %q", buf)
	}
}

func TestWriteAtSparseHoleIsZeroFilled(t *testing.T) {
	// A pwrite past EOF creates a hole. POSIX says it reads back as zeros;
	// ptlixfs has to materialise those zeros, because Lix stores whole bytes
	// and has no concept of a sparse row.
	buf := writeAt([]byte("ab"), []byte("Z"), 10)
	if len(buf) != 11 {
		t.Fatalf("len = %d, want 11", len(buf))
	}
	if !bytes.Equal(buf[:2], []byte("ab")) {
		t.Errorf("prefix damaged: %q", buf[:2])
	}
	for i := 2; i < 10; i++ {
		if buf[i] != 0 {
			t.Errorf("byte %d = %d, want 0 (the hole must read back as zeros)", i, buf[i])
		}
	}
	if buf[10] != 'Z' {
		t.Errorf("byte 10 = %q", buf[10])
	}
}

func TestWriteAtReusesSpareCapacityWithoutLeakingGarbage(t *testing.T) {
	// Force spare capacity that already holds non-zero bytes, then write past
	// the end: the gap must still read back as zeros, not as the old bytes.
	backing := make([]byte, 4, 64)
	for i := range backing[:cap(backing)] {
		backing[:cap(backing)][i] = 0xAA
	}
	backing = backing[:4]
	copy(backing, "abcd")
	out := writeAt(backing, []byte("Z"), 10)
	for i := 4; i < 10; i++ {
		if out[i] != 0 {
			t.Fatalf("byte %d = %#x: stale capacity leaked into a hole", i, out[i])
		}
	}
}

func TestWriteAtNegativeOffsetIsIgnored(t *testing.T) {
	buf := writeAt([]byte("abc"), []byte("x"), -1)
	if string(buf) != "abc" {
		t.Errorf("got %q", buf)
	}
}

func TestReadAt(t *testing.T) {
	buf := []byte("0123456789")
	dest := make([]byte, 4)

	if n := readAt(buf, dest, 0); n != 4 || string(dest[:n]) != "0123" {
		t.Errorf("n=%d %q", n, dest[:n])
	}
	if n := readAt(buf, dest, 8); n != 2 || string(dest[:n]) != "89" {
		t.Errorf("short read at the end: n=%d %q", n, dest[:n])
	}
	if n := readAt(buf, dest, 10); n != 0 {
		t.Errorf("a read starting at EOF must return 0, got %d", n)
	}
	if n := readAt(buf, dest, 99); n != 0 {
		t.Errorf("a read past EOF must return 0, got %d", n)
	}
	if n := readAt(buf, dest, -1); n != 0 {
		t.Errorf("a negative offset must return 0, got %d", n)
	}
	if n := readAt(nil, dest, 0); n != 0 {
		t.Errorf("reading an empty file must return 0, got %d", n)
	}
}

func TestTruncateBuf(t *testing.T) {
	if got := truncateBuf([]byte("abcdef"), 3); string(got) != "abc" {
		t.Errorf("shrink: %q", got)
	}
	if got := truncateBuf([]byte("abc"), 0); len(got) != 0 {
		t.Errorf("to zero: %q", got)
	}
	got := truncateBuf([]byte("abc"), 6)
	if len(got) != 6 || string(got[:3]) != "abc" {
		t.Fatalf("grow: %q", got)
	}
	for i := 3; i < 6; i++ {
		if got[i] != 0 {
			t.Errorf("ftruncate past EOF must zero-fill; byte %d = %d", i, got[i])
		}
	}
	if got := truncateBuf([]byte("abc"), -5); len(got) != 0 {
		t.Errorf("a negative size must clamp to 0, got %q", got)
	}
	if got := truncateBuf([]byte("abc"), 3); string(got) != "abc" {
		t.Errorf("no-op truncate: %q", got)
	}
}

func TestTruncateGrowZeroesStaleCapacity(t *testing.T) {
	backing := make([]byte, 2, 32)
	for i := range backing[:cap(backing)] {
		backing[:cap(backing)][i] = 0xBB
	}
	backing = backing[:2]
	copy(backing, "ab")
	out := truncateGrow(backing, 8)
	for i := 2; i < 8; i++ {
		if out[i] != 0 {
			t.Fatalf("byte %d = %#x: ftruncate exposed stale bytes", i, out[i])
		}
	}
}

// TestAppendByRewriteCost documents the write amplification in an executable
// form: N appends of one byte each move O(N^2) bytes, because every flush is
// a whole-file PUT. If this ever stops being true, the README is wrong.
func TestAppendByRewriteCost(t *testing.T) {
	var buf []byte
	var bytesOnWire int
	for i := 0; i < 100; i++ {
		buf = writeAt(buf, []byte{byte(i)}, int64(len(buf)))
		bytesOnWire += len(buf) // one whole-file PUT per flush
	}
	if len(buf) != 100 {
		t.Fatalf("len = %d", len(buf))
	}
	const want = 100 * 101 / 2
	if bytesOnWire != want {
		t.Errorf("bytes on the wire = %d, want %d (n(n+1)/2)", bytesOnWire, want)
	}
}

func TestGrowCap(t *testing.T) {
	if got := growCap(0, 10); got < 10 {
		t.Errorf("growCap(0,10) = %d", got)
	}
	if got := growCap(4096, 5000); got != 8192 {
		t.Errorf("growCap(4096,5000) = %d, want 8192", got)
	}
	if got := growCap(8192, 8192); got != 8192 {
		t.Errorf("growCap(8192,8192) = %d", got)
	}
}

// --- read cache ----------------------------------------------------------

func TestContentCacheEtagValidated(t *testing.T) {
	c := newContentCache(1 << 20)
	c.put("/a", "etag1", []byte("v1"))

	if got, ok := c.get("/a", "etag1"); !ok || string(got) != "v1" {
		t.Errorf("hit = %q %v", got, ok)
	}
	// A different etag means another writer changed the file. Serving the old
	// bytes here would be a correctness bug, not a cache miss.
	if _, ok := c.get("/a", "etag2"); ok {
		t.Error("a stale etag must miss")
	}
	if _, ok := c.get("/a", "etag1"); ok {
		t.Error("the stale entry must have been evicted on detection")
	}
}

func TestContentCacheNoEtagIsNotCached(t *testing.T) {
	c := newContentCache(1 << 20)
	c.put("/a", "", []byte("v1"))
	if _, ok := c.get("/a", ""); ok {
		t.Error("bytes with no validator must never be cached")
	}
	if used, _, n := c.stats(); used != 0 || n != 0 {
		t.Errorf("cache took %d bytes in %d entries", used, n)
	}
}

func TestContentCacheEvictsLRU(t *testing.T) {
	c := newContentCache(10)
	c.put("/a", "e", []byte("12345"))
	c.put("/b", "e", []byte("12345"))
	if _, ok := c.get("/a", "e"); !ok {
		t.Fatal("a evicted too early")
	}
	// /a is now most-recently-used; adding /c must evict /b.
	c.put("/c", "e", []byte("12345"))
	if _, ok := c.get("/b", "e"); ok {
		t.Error("b should have been evicted")
	}
	if _, ok := c.get("/a", "e"); !ok {
		t.Error("a was the most recently used and should have survived")
	}
	if used, capacity, _ := c.stats(); used > capacity {
		t.Errorf("cache over cap: %d > %d", used, capacity)
	}
}

func TestContentCacheOversizedEntryDropped(t *testing.T) {
	c := newContentCache(10)
	c.put("/a", "e", []byte("12345"))
	c.put("/big", "e", make([]byte, 100))
	if _, ok := c.get("/big", "e"); ok {
		t.Error("an entry larger than the whole cache must not be stored")
	}
	if _, ok := c.get("/a", "e"); !ok {
		t.Error("an oversized put must not evict everything else")
	}
}

func TestContentCacheInvalidate(t *testing.T) {
	c := newContentCache(1 << 20)
	c.put("/d/a", "e", []byte("1"))
	c.put("/d/b", "e", []byte("2"))
	c.put("/dd/c", "e", []byte("3"))

	c.invalidate("/d/a")
	if _, ok := c.get("/d/a", "e"); ok {
		t.Error("invalidate failed")
	}
	c.invalidatePrefix("/d")
	if _, ok := c.get("/d/b", "e"); ok {
		t.Error("invalidatePrefix failed")
	}
	if _, ok := c.get("/dd/c", "e"); !ok {
		t.Error("invalidatePrefix must be component-aware: /dd is not under /d")
	}
}

func TestContentCacheDisabled(t *testing.T) {
	c := newContentCache(0)
	c.put("/a", "e", []byte("x"))
	if _, ok := c.get("/a", "e"); ok {
		t.Error("a zero-cap cache must store nothing")
	}
}

func TestContentCachePutCopiesInput(t *testing.T) {
	c := newContentCache(1 << 20)
	src := []byte("abc")
	c.put("/a", "e", src)
	src[0] = 'Z' // the caller reuses its buffer, as the write path does
	if got, _ := c.get("/a", "e"); string(got) != "abc" {
		t.Errorf("cache aliased the caller's buffer: %q", got)
	}
}
