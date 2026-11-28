package volfmt

import (
	"math/rand"
	"testing"
)

// cutRef is the byte-at-a-time FastCDC loop Cut must agree with exactly.
func cutRef(c *Chunker, data []byte) int {
	n := len(data)
	if n <= c.p.Min {
		return n
	}
	if n > c.p.Max {
		n = c.p.Max
	}
	normal := min(c.p.Avg, n)
	var fp uint64
	i := c.p.Min
	for ; i < normal; i++ {
		fp = (fp << 1) + gear[data[i]]
		if fp&c.maskS == 0 {
			return i + 1
		}
	}
	for ; i < n; i++ {
		fp = (fp << 1) + gear[data[i]]
		if fp&c.maskL == 0 {
			return i + 1
		}
	}
	return n
}

// gearScan returns the byte loop's hash and first match for any start,
// mask and length (every position of a four-byte step, and the tail).
func TestGearScanIsTheByteLoop(t *testing.T) {
	r := rand.New(rand.NewSource(3))
	data := make([]byte, 1<<16)
	r.Read(data)
	ref := func(fp uint64, b []byte, m uint64) (uint64, int) {
		for i := range b {
			if fp = fp<<1 + gear[b[i]]; fp&m == 0 {
				return fp, i
			}
		}
		return fp, -1
	}
	for _, m := range []uint64{1 << 63, 3 << 62, 1<<63 | 1<<16, 7, cdcMask(13), cdcMask(17), ^uint64(0)} {
		for k := 0; k < 2000; k++ {
			off, n := r.Intn(len(data)), r.Intn(300)
			b := data[off:min(off+n, len(data))]
			fp := r.Uint64()
			wf, wi := ref(fp, b, m)
			if gf, gi := gearScan(fp, b, m); gf != wf || gi != wi {
				t.Fatalf("mask %x len %d: (%x, %d), byte loop (%x, %d)", m, len(b), gf, gi, wf, wi)
			}
		}
	}
}

// Cut places every cut where the byte loop does: random, repetitive and
// zero data, at every length around the bounds, and with small parameters
// that cut often.
func TestCutMatchesByteLoop(t *testing.T) {
	r := rand.New(rand.NewSource(11))
	inputs := [][]byte{make([]byte, 3<<20), make([]byte, 1<<20), make([]byte, 1<<20)}
	r.Read(inputs[0])
	for i := range inputs[1] {
		inputs[1][i] = "abcabcabd"[i%9]
	}
	for _, p := range []CDCParams{FileCDC, {Min: 64, Avg: 128, Max: 1024}, {Min: 100, Avg: 256, Max: 333}} {
		c := NewChunker(p)
		for _, in := range inputs {
			for off := 0; off < len(in); {
				want := cutRef(c, in[off:])
				if got := c.Cut(in[off:]); got != want {
					t.Fatalf("%+v at %d: cut %d, byte loop %d", p, off, got, want)
				}
				off += want
			}
		}
		for n := max(p.Min-3, 0); n <= p.Max+9; n += 1 + n/512 {
			b := make([]byte, n)
			r.Read(b)
			if got, want := c.Cut(b), cutRef(c, b); got != want {
				t.Fatalf("%+v len %d: cut %d, byte loop %d", p, n, got, want)
			}
		}
	}
}

func BenchmarkSplit(b *testing.B) {
	data := make([]byte, 1<<20)
	rand.New(rand.NewSource(1)).Read(data)
	c := NewChunker(FileCDC)
	b.SetBytes(int64(len(data)))
	for i := 0; i < b.N; i++ {
		c.Split(data)
	}
}

func BenchmarkSplitByteLoop(b *testing.B) {
	data := make([]byte, 1<<20)
	rand.New(rand.NewSource(1)).Read(data)
	c := NewChunker(FileCDC)
	b.SetBytes(int64(len(data)))
	for i := 0; i < b.N; i++ {
		for d := data; len(d) > 0; {
			d = d[cutRef(c, d):]
		}
	}
}
