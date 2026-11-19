package volimg

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"math/rand/v2"
	"testing"
	"testing/iotest"
)

func cdcData(seed uint64, n int) []byte {
	r := rand.New(rand.NewPCG(seed, seed^0x9e3779b97f4a7c15))
	b := make([]byte, n)
	for i := range b {
		b[i] = byte(r.Uint32())
	}
	return b
}

// textData is compressible, low-entropy content (like source files): the
// chunker must still find cut points in it.
func textData(seed uint64, n int) []byte {
	r := rand.New(rand.NewPCG(seed, 7))
	var b bytes.Buffer
	for b.Len() < n {
		b.WriteString("w")
		b.WriteString(string(rune('a' + r.IntN(26))))
		b.WriteString(string(rune('0' + r.IntN(10))))
		b.WriteByte(' ')
	}
	return b.Bytes()[:n]
}

func cuts(lens []int) []int {
	out := make([]int, 0, len(lens))
	at := 0
	for _, n := range lens {
		at += n
		out = append(out, at)
	}
	return out
}

// The gear table and the cut points are part of the format: two hosts must
// cut the same bytes the same way for the catalog to dedup them. A change
// here is a new format, never an edit.
func TestFastCDCGolden(t *testing.T) {
	h := sha256.New()
	for _, g := range gear {
		var b [8]byte
		for i := range b {
			b[i] = byte(g >> (8 * i))
		}
		h.Write(b[:])
	}
	if got := hex.EncodeToString(h.Sum(nil)); got != fastcdcGearSum {
		t.Fatalf("gear table changed: %s", got)
	}
	c := NewChunker(FileCDC)
	got := cuts(c.Split(cdcData(1, 1<<20)))
	h = sha256.New()
	for _, x := range got {
		h.Write([]byte{byte(x), byte(x >> 8), byte(x >> 16), byte(x >> 24)})
	}
	if s := hex.EncodeToString(h.Sum(nil)); s != fastcdcCutSum || len(got) != fastcdcCutCount {
		t.Fatalf("cut points changed: %d cuts, sum %s", len(got), s)
	}
}

func TestFastCDCBoundsAndDeterminism(t *testing.T) {
	for _, p := range []CDCParams{FileCDC, {Min: 8 << 10, Avg: 32 << 10, Max: 256 << 10}, {Min: 64, Avg: 256, Max: 1024}} {
		c := NewChunker(p)
		for seed := uint64(0); seed < 3; seed++ {
			for _, data := range [][]byte{cdcData(seed, 1<<20+int(seed)*777), textData(seed, 1<<20), make([]byte, 600<<10)} {
				a := c.Split(data)
				b := c.Split(append([]byte(nil), data...))
				if len(a) != len(b) {
					t.Fatalf("%v: not deterministic", p)
				}
				sum := 0
				for i, n := range a {
					if n != b[i] {
						t.Fatalf("%v: not deterministic at chunk %d", p, i)
					}
					if n > p.Max || (n < p.Min && i != len(a)-1) {
						t.Fatalf("%v: chunk %d is %d bytes", p, i, n)
					}
					sum += n
				}
				if sum != len(data) {
					t.Fatalf("%v: chunks sum to %d of %d", p, sum, len(data))
				}
			}
		}
	}
}

func TestFastCDCAverage(t *testing.T) {
	c := NewChunker(FileCDC)
	for _, data := range [][]byte{cdcData(3, 4<<20), textData(3, 4<<20)} {
		n := len(c.Split(data))
		avg := len(data) / n
		if avg < FileCDC.Avg/2 || avg > FileCDC.Avg*2 {
			t.Fatalf("average chunk %d, want about %d", avg, FileCDC.Avg)
		}
	}
}

// Stream must cut exactly as Split does, however the reader splits its reads.
func TestFastCDCStreamMatchesSplit(t *testing.T) {
	c := NewChunker(FileCDC)
	data := cdcData(9, 2<<20+12345)
	want := c.Split(data)
	for _, r := range []io.Reader{bytes.NewReader(data), iotest.OneByteReader(bytes.NewReader(data[:100<<10])), iotest.HalfReader(bytes.NewReader(data))} {
		var got []int
		var all []byte
		if err := c.Stream(r, func(ch []byte) error {
			got = append(got, len(ch))
			all = append(all, ch...)
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(all, data[:len(all)]) {
			t.Fatal("stream bytes differ")
		}
		w := c.Split(data[:len(all)])
		if len(all) == len(data) {
			w = want
		}
		if len(got) != len(w) {
			t.Fatalf("stream cut %d chunks, split %d", len(got), len(w))
		}
		for i := range got {
			if got[i] != w[i] {
				t.Fatalf("chunk %d: stream %d split %d", i, got[i], w[i])
			}
		}
	}
}

// An insertion or deletion only moves the cuts near it: the chunking
// resynchronizes, so almost every chunk of the edited stream is a chunk of
// the original. This is what lets an edited file reuse its stored chunks.
func TestFastCDCBoundaryStability(t *testing.T) {
	c := NewChunker(FileCDC)
	r := rand.New(rand.NewPCG(42, 43))
	totalChanged := 0
	const trials = 24
	defer func() {
		if avg := float64(totalChanged) / trials; avg > 3 {
			t.Errorf("an edit changed %.1f chunks on average", avg)
		}
	}()
	for trial := 0; trial < trials; trial++ {
		var data []byte
		if trial%2 == 0 {
			data = cdcData(uint64(trial), 1<<20)
		} else {
			data = textData(uint64(trial), 1<<20)
		}
		pos := r.IntN(len(data))
		var edited []byte
		k := 1 + r.IntN(4096)
		if trial%3 == 0 {
			// deletion
			end := min(pos+k, len(data))
			edited = append(append([]byte(nil), data[:pos]...), data[end:]...)
		} else {
			ins := cdcData(uint64(1000+trial), k)
			edited = append(append(append([]byte(nil), data[:pos]...), ins...), data[pos:]...)
		}
		orig := map[[32]byte]bool{}
		at := 0
		for _, n := range c.Split(data) {
			orig[sha256.Sum256(data[at:at+n])] = true
			at += n
		}
		lens := c.Split(edited)
		shared, changed := 0, 0
		at = 0
		for _, n := range lens {
			if orig[sha256.Sum256(edited[at:at+n])] {
				shared++
			} else {
				changed++
			}
			at += n
		}
		// The edit touches one chunk; FastCDC's min-size skip (and its
		// position-dependent masks) can carry the change into the next few
		// before the cuts line up again.
		if changed*4 > len(lens) || changed > 8 {
			t.Fatalf("trial %d: an edit of %d bytes at %d changed %d of %d chunks", trial, k, pos, changed, len(lens))
		}
		totalChanged += changed
		// Cuts before the edit are identical.
		pre := 0
		at = 0
		for _, n := range c.Split(data) {
			if at+n+FileCDC.Max >= pos {
				break
			}
			pre++
			at += n
		}
		a, b := c.Split(data), lens
		for i := 0; i < pre; i++ {
			if a[i] != b[i] {
				t.Fatalf("trial %d: cut %d before the edit moved", trial, i)
			}
		}
	}
}

func TestFastCDCSmallInputs(t *testing.T) {
	c := NewChunker(FileCDC)
	if got := c.Split(nil); len(got) != 0 {
		t.Fatalf("empty input cut into %v", got)
	}
	for _, n := range []int{1, FileCDC.Min - 1, FileCDC.Min, FileCDC.Min + 1} {
		got := c.Split(make([]byte, n))
		if n <= FileCDC.Min && (len(got) != 1 || got[0] != n) {
			t.Fatalf("%d bytes cut into %v", n, got)
		}
	}
	// A run of one byte value hashes the same from every cut: its chunks are
	// all one length (but the last), so a zero-filled file dedups with itself.
	z := c.Split(make([]byte, 1<<20))
	for i, n := range z[:len(z)-1] {
		if n != z[0] {
			t.Fatalf("zero chunk %d is %d bytes, the first %d", i, n, z[0])
		}
	}
	if err := (CDCParams{Min: 100, Avg: 300, Max: 1000}).Validate(); err == nil {
		t.Fatal("a non power of two average validated")
	}
}

// Pinned by TestFastCDCGolden.
const (
	fastcdcGearSum  = "b909818c92341acf5aeba119c2833d71f4421fee2fe1302c5b4b261e5b901205"
	fastcdcCutSum   = "88efdbb7eb45e6c55f95a79f00de4ac736cdab8a9c6b7a13dfacbeb0dfa8d6db"
	fastcdcCutCount = 30
)
