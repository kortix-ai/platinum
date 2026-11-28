package volfmt

import (
	"errors"
	"io"
	"math/bits"
)

// FastCDC content-defined chunking (Xia et al., "FastCDC: a Fast and
// Efficient Content-Defined Chunking Approach for Data Deduplication", USENIX
// ATC 2016) with normalized chunking at level 2.
//
// A cut is placed after byte i when the gear hash of the bytes since the
// chunk began (at least Min of them) has the mask's bits clear. The hash at
// byte i depends only on the last 64 bytes, so the same content cuts at the
// same places wherever it sits in a stream: an insertion or deletion moves
// the cuts around it and the chunking resynchronizes within a chunk or two.
// Before the normal size the mask is harder (two more bits), after it easier
// (two fewer), which narrows the size distribution around Avg.
//
// The gear table and the masks are part of the volume format: chunk shas are
// deduplicated across writers, so two hosts must cut the same bytes the same
// way. TestFastCDCGolden pins both.

// CDCParams are a chunker's size bounds. Avg must be a power of two.
type CDCParams struct {
	Min, Avg, Max int
}

// FileCDC are the bounds format 2 cuts file data with. A file smaller than
// Min is one chunk. On ten sessions of the depot workload (P5 in
// docs/internal/volume-node-share-plan.md) 4/16/128, 8/32/256 and 16/64/256
// KiB dedup alike (9.0x); 8/32/256 keeps the catalog to ~4k rows and the
// recipes to ~1.6 MB per 600 MB session, and an edit re-stores a chunk or
// two of ~32 KiB.
var FileCDC = CDCParams{Min: 8 << 10, Avg: 32 << 10, Max: 256 << 10}

// Validate reports whether p can chunk.
func (p CDCParams) Validate() error {
	if p.Min < 64 || p.Avg <= p.Min || p.Max <= p.Avg || p.Avg&(p.Avg-1) != 0 || p.Max > 16<<20 {
		return errors.New("volfmt: bad CDC parameters")
	}
	return nil
}

// gear is the 256-entry gear table: splitmix64 from a fixed seed.
var gear = func() (t [256]uint64) {
	x := uint64(0x5054564d43444331) // "PTVMCDC1"
	for i := range t {
		x += 0x9e3779b97f4a7c15
		z := x
		z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9
		z = (z ^ (z >> 27)) * 0x94d049bb133111eb
		t[i] = z ^ (z >> 31)
	}
	return t
}()

// cdcMask has n one bits spread evenly over bits 63..16 of the hash. The gear
// hash shifts left, so a high bit depends on more of the window than a low
// one; spreading the bits over the top 48 makes a cut depend on ~48 bytes.
func cdcMask(n int) uint64 {
	if n <= 0 {
		return 0
	}
	var m uint64
	for i := 0; i < n; i++ {
		m |= 1 << (63 - (i*48)/n)
	}
	return m
}

// Chunker cuts byte slices with one set of parameters.
type Chunker struct {
	p            CDCParams
	maskS, maskL uint64
}

// NewChunker builds a chunker; it panics on invalid parameters (they are
// compile-time constants in every caller).
func NewChunker(p CDCParams) *Chunker {
	if err := p.Validate(); err != nil {
		panic(err)
	}
	b := bits.TrailingZeros(uint(p.Avg))
	return &Chunker{p: p, maskS: cdcMask(b + 2), maskL: cdcMask(b - 2)}
}

// Params returns the chunker's bounds.
func (c *Chunker) Params() CDCParams { return c.p }

// Cut returns the length of the first chunk of data: all of it when it is no
// longer than Min, at most Max.
func (c *Chunker) Cut(data []byte) int {
	n := len(data)
	if n <= c.p.Min {
		return n
	}
	if n > c.p.Max {
		n = c.p.Max
	}
	normal := c.p.Avg
	if normal > n {
		normal = n
	}
	fp, at := gearScan(0, data[c.p.Min:normal], c.maskS)
	if at >= 0 {
		return c.p.Min + at + 1
	}
	if _, at = gearScan(fp, data[normal:n], c.maskL); at >= 0 {
		return normal + at + 1
	}
	return n
}

// gearScan rolls the gear hash over b from fp,
//
//	fp = fp<<1 + gear[b[i]]
//
// and returns the first i after which fp&mask == 0 (-1: none) with the hash
// there (after all of b when none). It takes four bytes a step: each step's
// four hashes come from the hash before it (fp<<k plus the step's own
// bytes' terms), so the loop carries one shift and add per four bytes
// instead of four, ~1.5x the byte loop's speed. The hashes, and so the cut
// points, are the byte loop's (TestGearScanIsTheByteLoop).
func gearScan(fp uint64, b []byte, mask uint64) (uint64, int) {
	g := &gear
	i := 0
	for ; len(b)-i >= 4; i += 4 {
		w := b[i : i+4 : i+4]
		g0, g1, g2, g3 := g[w[0]], g[w[1]], g[w[2]], g[w[3]]
		t1 := g0<<1 + g1
		f0 := fp<<1 + g0
		f1 := fp<<2 + t1
		f2 := fp<<3 + (t1<<1 + g2)
		f3 := fp<<4 + (t1<<2 + (g2<<1 + g3))
		if f0&mask == 0 || f1&mask == 0 || f2&mask == 0 || f3&mask == 0 {
			switch {
			case f0&mask == 0:
				return f0, i
			case f1&mask == 0:
				return f1, i + 1
			case f2&mask == 0:
				return f2, i + 2
			}
			return f3, i + 3
		}
		fp = f3
	}
	for ; i < len(b); i++ {
		if fp = fp<<1 + g[b[i]]; fp&mask == 0 {
			return fp, i
		}
	}
	return fp, -1
}

// Split returns the chunk lengths of data, in order. They sum to len(data).
func (c *Chunker) Split(data []byte) []int {
	var out []int
	for len(data) > 0 {
		n := c.Cut(data)
		out = append(out, n)
		data = data[n:]
	}
	return out
}

// Stream chunks everything r yields, calling fn with each chunk in order.
// The slice fn gets is only valid during the call. A chunk never depends on
// how r splits its reads.
func (c *Chunker) Stream(r io.Reader, fn func(chunk []byte) error) error {
	return c.StreamBuf(r, nil, fn)
}

// StreamBufLen is the working buffer StreamBuf takes.
func (c *Chunker) StreamBufLen() int { return 2 * c.p.Max }

// StreamBuf is Stream cutting in buf (StreamBufLen bytes of capacity; a
// smaller one is replaced). A planner cuts one stream per changed file, and
// a fresh 512 KiB buffer for each of a commit's million small files was
// most of what the commit allocated.
func (c *Chunker) StreamBuf(r io.Reader, buf []byte, fn func(chunk []byte) error) error {
	if cap(buf) < 2*c.p.Max {
		buf = make([]byte, 0, 2*c.p.Max)
	}
	buf = buf[:0]
	eof := false
	for {
		for !eof && len(buf) < c.p.Max {
			n, err := r.Read(buf[len(buf):cap(buf)])
			buf = buf[:len(buf)+n]
			if err == io.EOF {
				eof = true
			} else if err != nil {
				return err
			}
		}
		if len(buf) == 0 {
			return nil
		}
		n := c.Cut(buf)
		if err := fn(buf[:n]); err != nil {
			return err
		}
		rest := copy(buf, buf[n:])
		buf = buf[:rest]
	}
}
