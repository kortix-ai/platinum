package volimg

import (
	"bytes"
	"compress/zlib"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"hash/adler32"
	"io"
	"math/rand/v2"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
	"testing/iotest"
)

// gpkEntry is one object of a synthesized pack.
type gpkEntry struct {
	typ   byte   // 1 commit, 2 tree, 3 blob, 4 tag, 6 ofs-delta, 7 ref-delta
	data  []byte // the inflated bytes
	level int
	back  int // an ofs-delta's base is this many entries back
	base  [20]byte
}

func gpkEncode(e gpkEntry, ofs uint64) (out []byte, distAt, distLen int) {
	size := uint64(len(e.data))
	c := e.typ<<4 | byte(size&15)
	size >>= 4
	for size != 0 {
		out = append(out, c|0x80)
		c = byte(size & 0x7f)
		size >>= 7
	}
	out = append(out, c)
	distAt = len(out)
	switch e.typ {
	case 6:
		var tmp [10]byte
		i := len(tmp) - 1
		o := ofs
		tmp[i] = byte(o & 0x7f)
		for o >>= 7; o != 0; o >>= 7 {
			o--
			i--
			tmp[i] = 0x80 | byte(o&0x7f)
		}
		out = append(out, tmp[i:]...)
		distLen = len(tmp) - i
	case 7:
		out = append(out, e.base[:]...)
	}
	if e.level == zlib.NoCompression {
		return append(out, gpkStored(e.data)...), distAt, distLen
	}
	var z bytes.Buffer
	w, _ := zlib.NewWriterLevel(&z, e.level)
	w.Write(e.data)
	w.Close()
	return append(out, z.Bytes()...), distAt, distLen
}

// gpkStored is data as a zlib stream of stored blocks, ended by an empty one.
// Written out here because compress/zlib's own bytes differ between Go
// releases: from 1.27 on it ends the stream with a different empty block.
func gpkStored(data []byte) []byte {
	z := []byte{0x78, 0x01}
	block := func(final byte, b []byte) {
		z = append(z, final)
		z = binary.LittleEndian.AppendUint16(z, uint16(len(b)))
		z = binary.LittleEndian.AppendUint16(z, ^uint16(len(b)))
		z = append(z, b...)
	}
	for rest := data; len(rest) > 0; {
		n := min(len(rest), 65535)
		block(0, rest[:n])
		rest = rest[n:]
	}
	block(1, nil)
	return binary.BigEndian.AppendUint32(z, adler32.Checksum(data))
}

// gpkPack builds a pack of es and returns it with the start offset of each
// entry and the ranges of its ofs-delta distances.
func gpkPack(es []gpkEntry) (pack []byte, starts []int64, dists []StreamRange) {
	pack = []byte("PACK\x00\x00\x00\x02")
	pack = binary.BigEndian.AppendUint32(pack, uint32(len(es)))
	for i, e := range es {
		starts = append(starts, int64(len(pack)))
		var ofs uint64
		if e.typ == 6 {
			// As in a real pack, the distance is to the entry the base is, so
			// it changes with whatever sits between the two.
			ofs = uint64(starts[i] - starts[max(i-e.back, 0)])
			if ofs == 0 {
				ofs = uint64(starts[i] - 12)
			}
		}
		b, at, n := gpkEncode(e, ofs)
		if n > 0 {
			dists = append(dists, StreamRange{starts[i] + int64(at), int64(n)})
		}
		pack = append(pack, b...)
	}
	sum := sha1.Sum(pack)
	return append(pack, sum[:]...), starts, dists
}

// gpkObjects makes n entries of mixed kinds and sizes from seed: mostly small
// and compressible, some incompressible, a few empty or large.
func gpkObjects(seed uint64, n int) []gpkEntry {
	r := rand.New(rand.NewPCG(seed, seed^0x5eed))
	out := make([]gpkEntry, n)
	for i := range out {
		var size int
		switch k := r.IntN(100); {
		case k < 3:
			size = 0
		case k < 70:
			size = 20 + r.IntN(300)
		case k < 96:
			size = 300 + r.IntN(3000)
		default:
			size = 3000 + r.IntN(30000)
		}
		var data []byte
		if r.IntN(4) == 0 {
			data = make([]byte, size)
			for j := range data {
				data[j] = byte(r.Uint32())
			}
		} else {
			data = textData(r.Uint64(), size)
		}
		e := gpkEntry{typ: []byte{1, 2, 3, 3, 3, 3, 6, 6, 7, 4}[r.IntN(10)], data: data, level: 6}
		switch e.typ {
		case 6:
			e.back = 1 + r.IntN(8)
		case 7:
			for j := range e.base {
				e.base[j] = byte(r.Uint32())
			}
		}
		out[i] = e
	}
	return out
}

func gpkRandBytes(seed uint64, n int) []byte {
	r := rand.New(rand.NewPCG(seed, seed))
	b := make([]byte, n)
	for i := range b {
		b[i] = byte(r.Uint32())
	}
	return b
}

type gpkChunk struct {
	sha  SHA
	n    int
	from []StreamRange
}

// gpkCut cuts stream with StreamParts and returns the chunks, checking that
// each is the bytes of its ranges, that no chunk is over Max, and that the
// ranges of all of them are the stream, each byte once.
func gpkCut(t testing.TB, c *Chunker, stream []byte, wrap func(io.Reader) io.Reader) []gpkChunk {
	t.Helper()
	var r io.Reader = bytes.NewReader(stream)
	if wrap != nil {
		r = wrap(r)
	}
	var out []gpkChunk
	err := c.StreamParts(r, nil, func(raw []byte, from []StreamRange) error {
		if len(raw) == 0 || len(from) == 0 {
			t.Fatal("empty chunk")
		}
		if len(raw) > c.p.Max {
			t.Fatalf("chunk of %d bytes over Max %d", len(raw), c.p.Max)
		}
		var want []byte
		for _, f := range from {
			if f.Len <= 0 || f.Off < 0 || f.Off+f.Len > int64(len(stream)) {
				t.Fatalf("range %+v outside the %d byte stream", f, len(stream))
			}
			want = append(want, stream[f.Off:f.Off+f.Len]...)
		}
		if !bytes.Equal(raw, want) {
			t.Fatalf("a chunk of %d bytes is not the bytes of its ranges %v", len(raw), from)
		}
		out = append(out, gpkChunk{sha: Sum(raw), n: len(raw), from: append([]StreamRange(nil), from...)})
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	var all []StreamRange
	for _, ch := range out {
		all = append(all, ch.from...)
	}
	sort.Slice(all, func(i, j int) bool { return all[i].Off < all[j].Off })
	var at int64
	for _, f := range all {
		if f.Off != at {
			t.Fatalf("ranges are not the stream: one starts at %d, want %d", f.Off, at)
		}
		at += f.Len
	}
	if at != int64(len(stream)) {
		t.Fatalf("ranges cover %d bytes of %d", at, len(stream))
	}
	return out
}

func gpkSig(cs []gpkChunk) string {
	h := sha256.New()
	for _, ch := range cs {
		fmt.Fprintf(h, "%x %v;", ch.sha[:6], ch.from)
	}
	return hex.EncodeToString(h.Sum(nil))
}

// gpkBytes is what the chunks of a pack add up to, per sha.
func gpkBytes(cs []gpkChunk) map[SHA]int {
	m := map[SHA]int{}
	for _, c := range cs {
		m[c.sha] = c.n
	}
	return m
}

func gpkShared(a, b map[SHA]int) (n int) {
	for s, l := range a {
		if _, ok := b[s]; ok {
			n += l
		}
	}
	return
}

// A pack is cut at its entry boundaries, whatever the stream's reads look
// like; the chunks are the stream, and no range of one cuts through an
// ofs-delta distance.
func TestGitPackCutAtEntries(t *testing.T) {
	c := NewChunker(FileCDC)
	es := gpkObjects(1, 3000)
	// An entry longer than a chunk may be (incompressible), and an empty one.
	big := gpkRandBytes(9, 700<<10)
	es = append(es[:1500], append([]gpkEntry{{typ: 3, data: big, level: 1}, {typ: 3, level: 6}}, es[1500:]...)...)
	pack, starts, dists := gpkPack(es)
	var want []gpkChunk
	for name, wrap := range map[string]func(io.Reader) io.Reader{
		"whole":   nil,
		"onebyte": iotest.OneByteReader,
		"half":    iotest.HalfReader,
		"dataerr": iotest.DataErrReader,
	} {
		if name == "onebyte" && testing.Short() {
			continue
		}
		cs := gpkCut(t, c, pack, wrap)
		if want == nil {
			want = cs
		} else if gpkSig(cs) != gpkSig(want) {
			t.Fatalf("%s reads cut differently", name)
		}
	}
	bounds := map[int64]bool{0: true, 12: true, int64(len(pack) - 20): true}
	for _, s := range starts {
		bounds[s] = true
	}
	end := func(i int) int64 {
		if i+1 < len(starts) {
			return starts[i+1]
		}
		return int64(len(pack) - 20)
	}
	inBig := func(off int64) bool {
		for i, s := range starts {
			if end(i)-s > int64(c.p.Max) && off > s && off < end(i) {
				return true
			}
		}
		return false
	}
	var split, whole int
	for _, ch := range want {
		for _, f := range ch.from {
			for _, d := range dists {
				if lo, hi := max(f.Off, d.Off), min(f.Off+f.Len, d.Off+d.Len); lo < hi && (lo != d.Off || hi != d.Off+d.Len) {
					t.Fatalf("range %+v cuts through the distance at %+v", f, d)
				}
			}
		}
		if len(ch.from) > 1 {
			split++
		} else {
			whole++
		}
		// A chunk begins where an entry, or its first run of distances,
		// does.
		if f := ch.from[0]; !bounds[f.Off] && !inBig(f.Off) {
			isDist := false
			for _, d := range dists {
				isDist = isDist || d.Off == f.Off
			}
			if !isDist {
				t.Fatalf("a chunk begins at %d, not at an entry", f.Off)
			}
		}
	}
	avg := len(pack) / len(want)
	t.Logf("%d entries, %d bytes -> %d chunks (%d with their distances out, %d whole), avg %d bytes", len(es), len(pack), len(want), split, whole, avg)
	if split == 0 {
		t.Fatal("no chunk had its distances taken out")
	}
	if avg < GitPackCDC.Avg/4 || avg > 3*GitPackCDC.Avg {
		t.Fatalf("average chunk %d bytes, want near %d", avg, GitPackCDC.Avg)
	}
	// The big entry is cut as bytes between its own boundaries.
	var inside int
	for _, ch := range want {
		if f := ch.from[0]; f.Off >= starts[1500] && f.Off < starts[1501] {
			inside++
		}
	}
	if inside < 3 {
		t.Fatalf("the 700 KiB entry is %d chunks", inside)
	}
}

// Entries two packs share cut the same way in both, whatever the distances
// to their bases are: a pack with other entries between the shared ones, so
// that the distances differ, shares chunks, which FastCDC over the same bytes
// does not, and nor do chunks with their distances in them.
func TestGitPackSharedEntriesDedupe(t *testing.T) {
	c := NewChunker(FileCDC)
	shared := gpkObjects(2, 4000)
	packA, startsA, _ := gpkPack(shared)
	ca := gpkCut(t, c, packA, nil)
	// Pack B is A with an entry of 40 KiB put in before every third chunk of
	// A: A's chunks all come back, but the distances of the deltas whose
	// bases lie before an insertion are not A's.
	insert := map[int64]bool{}
	for i, ch := range ca {
		if i%3 == 2 {
			insert[ch.from[0].Off] = true
		}
	}
	var b []gpkEntry
	for i, e := range shared {
		if insert[startsA[i]] {
			b = append(b, gpkEntry{typ: 3, data: gpkRandBytes(uint64(i), 40<<10), level: 1})
		}
		b = append(b, e)
	}
	packB, _, _ := gpkPack(b)
	cb := gpkCut(t, c, packB, nil)
	got := gpkShared(gpkBytes(ca), gpkBytes(cb))
	var fa, fb []gpkChunk
	for _, p := range []struct {
		pack []byte
		out  *[]gpkChunk
	}{{packA, &fa}, {packB, &fb}} {
		off := 0
		for _, n := range c.Split(p.pack) {
			*p.out = append(*p.out, gpkChunk{sha: Sum(p.pack[off : off+n]), n: n})
			off += n
		}
	}
	fast := gpkShared(gpkBytes(fa), gpkBytes(fb))
	// The same cuts, with every distance left in its chunk.
	old := gitPackMinSplit
	gitPackMinSplit = 1 << 30
	wa, wb := gpkCut(t, c, packA, nil), gpkCut(t, c, packB, nil)
	gitPackMinSplit = old
	whole := gpkShared(gpkBytes(wa), gpkBytes(wb))
	t.Logf("pack A %d bytes, B %d bytes: distances out share %d bytes (%.0f%%), in %d (%.0f%%), FastCDC %d (%.0f%%)",
		len(packA), len(packB), got, 100*float64(got)/float64(len(packA)), whole, 100*float64(whole)/float64(len(packA)), fast, 100*float64(fast)/float64(len(packA)))
	if got <= whole || got < 3*fast || got < len(packA)*95/100 {
		t.Fatalf("distances out share %d bytes, in %d, FastCDC %d, of %d", got, whole, fast, len(packA))
	}
	// The same pack twice is the same chunks.
	if gpkSig(gpkCut(t, c, packA, nil)) != gpkSig(ca) {
		t.Fatal("a pack cut twice differs")
	}
}

// Groups of entries too small for the spans to pay keep their distances.
func TestGitPackSmallEntriesStayWhole(t *testing.T) {
	c := NewChunker(FileCDC)
	r := rand.New(rand.NewPCG(4, 4))
	var es []gpkEntry
	for i := 0; i < 6000; i++ {
		es = append(es, gpkEntry{typ: 6, back: 1 + r.IntN(4), data: textData(r.Uint64(), 10+r.IntN(20)), level: 6})
	}
	pack, _, _ := gpkPack(es)
	cs := gpkCut(t, c, pack, nil)
	for _, ch := range cs {
		if len(ch.from) != 1 {
			t.Fatalf("a chunk of small entries is %d ranges", len(ch.from))
		}
	}
	if len(cs) < 5 {
		t.Fatalf("%d chunks", len(cs))
	}
}

// What is not a pack, or stops being one, is FastCDC's, and the chunks are
// still the stream.
func TestGitPackFallbacks(t *testing.T) {
	c := NewChunker(FileCDC)
	es := gpkObjects(4, 800)
	pack, starts, _ := gpkPack(es)
	rnd := gpkRandBytes(5, 300<<10)
	zeroPad := append(append([]byte(nil), pack...), make([]byte, 3000)...)
	corrupt := append([]byte(nil), pack...)
	for i := 0; i < 6; i++ {
		corrupt[starts[400]+int64(8+i)] ^= 0xff
	}
	lie := append([]byte(nil), pack...)
	lie[starts[300]] ^= 0x07 // the entry's declared size no longer fits its stream
	for name, in := range map[string][]byte{
		"empty":        nil,
		"short":        []byte("PACK\x00\x00"),
		"header only":  pack[:12],
		"random":       rnd,
		"pack magic":   append([]byte("PACK\x00\x00\x00\x02\x00\x00\x00\x09"), rnd...),
		"version 9":    append([]byte("PACK\x00\x00\x00\x09\x00\x00\x00\x09"), rnd...),
		"zero objects": append([]byte("PACK\x00\x00\x00\x02\x00\x00\x00\x00"), rnd...),
		"truncated":    pack[:len(pack)/2],
		"cut in entry": pack[:starts[200]+7],
		"corrupt":      corrupt,
		"wrong size":   lie,
		"no trailer":   pack[:len(pack)-20],
		"zero padded":  zeroPad,
		"trailing":     append(append([]byte(nil), pack...), rnd...),
	} {
		t.Run(name, func(t *testing.T) {
			gpkCut(t, c, in, nil)
			gpkCut(t, c, in, iotest.HalfReader)
		})
	}
	// Up to the bad entry, the cuts are the entries'.
	cs := gpkCut(t, c, corrupt, nil)
	var before int
	for _, ch := range cs {
		if ch.from[0].Off < starts[400] {
			before++
		}
	}
	if before < 2 {
		t.Fatalf("only %d chunks before the corrupt entry", before)
	}
	// A pack followed by padding: its entries are still chunks.
	if got, want := len(gpkCut(t, c, zeroPad, nil)), len(gpkCut(t, c, pack, nil)); got < want-1 || got > want+1 {
		t.Fatalf("padding changed %d chunks to %d", want, got)
	}
}

// A few KiB that inflate to hundreds of MiB are not inflated: the pack is cut
// as bytes, and what comes before them is still cut at its entries.
func TestGitPackInflateBound(t *testing.T) {
	c := NewChunker(FileCDC)
	es := gpkObjects(12, 300)
	es = append(es, gpkEntry{typ: 3, data: make([]byte, 400<<20), level: 9})
	es = append(es, gpkObjects(13, 50)...)
	pack, _, _ := gpkPack(es)
	if len(pack) > 2<<20 {
		t.Fatalf("the bomb is %d bytes", len(pack))
	}
	n := 0
	err := c.streamGitPack(pack[:12], bytes.NewReader(pack[12:]), nil, func([]byte, []StreamRange) error { return nil },
		func(start, end int64) { n++ }, nil)
	if err != nil {
		t.Fatal(err)
	}
	if n != 300 {
		t.Fatalf("%d entries parsed, want the 300 before the bomb", n)
	}
	gpkCut(t, c, pack, nil)
}

// Anything fn fails with, or the stream fails with, stops the cut.
func TestGitPackErrors(t *testing.T) {
	c := NewChunker(FileCDC)
	pack, _, _ := gpkPack(gpkObjects(6, 1500))
	boom := errors.New("boom")
	for k := 0; k < 12; k += 3 {
		n := 0
		err := c.StreamParts(bytes.NewReader(pack), nil, func([]byte, []StreamRange) error {
			if n++; n > k {
				return boom
			}
			return nil
		})
		if !errors.Is(err, boom) {
			t.Fatalf("fn failing at chunk %d: %v", k, err)
		}
	}
	for _, at := range []int{5, 100, 4000, len(pack) / 2, len(pack) - 5} {
		r := io.MultiReader(bytes.NewReader(pack[:at]), iotest.ErrReader(boom))
		err := c.StreamParts(r, nil, func([]byte, []StreamRange) error { return nil })
		if !errors.Is(err, boom) {
			t.Fatalf("stream failing at %d: %v", at, err)
		}
	}
	// A big entry's chunks, and its failures.
	big := gpkRandBytes(1, 600<<10)
	bp, _, _ := gpkPack([]gpkEntry{{typ: 3, data: big, level: 1}})
	n := 0
	err := c.StreamParts(bytes.NewReader(bp), nil, func([]byte, []StreamRange) error {
		if n++; n == 2 {
			return boom
		}
		return nil
	})
	if !errors.Is(err, boom) {
		t.Fatalf("fn failing inside a big entry: %v", err)
	}
	r := io.MultiReader(bytes.NewReader(bp[:400<<10]), iotest.ErrReader(boom))
	if err := c.StreamParts(r, nil, func([]byte, []StreamRange) error { return nil }); !errors.Is(err, boom) {
		t.Fatalf("stream failing inside a big entry: %v", err)
	}
}

// The cut is part of the format: these chunks must not move.
func TestGitPackCutGolden(t *testing.T) {
	c := NewChunker(FileCDC)
	// Stored zlib blocks (gpkStored): the bytes do not depend on the Go release.
	es := gpkObjects(7, 2500)
	for i := range es {
		es[i].level = zlib.NoCompression
	}
	pack, _, _ := gpkPack(es)
	cs := gpkCut(t, c, pack, nil)
	got := fmt.Sprintf("%d chunks %s", len(cs), gpkSig(cs)[:16])
	const want = "95 chunks 5f111ee174235a7e"
	if got != want {
		t.Fatalf("pack cut changed: got %q want %q (GitPackCDC %+v, min split %d)", got, want, GitPackCDC, gitPackMinSplit)
	}
}

// Real git packs: every entry boundary the parser finds is the offset git's
// own index records, for packs git writes with ofs-deltas, and the chunks
// are the pack.
func TestGitPackEntriesAgreeWithGit(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("no git")
	}
	dir := t.TempDir()
	git := func(args ...string) string {
		cmd := exec.Command("git", append([]string{"-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "gc.auto=0"}, args...)...)
		cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_SYSTEM=/dev/null")
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
		return string(out)
	}
	git("init", "-q", ".")
	r := rand.New(rand.NewPCG(11, 11))
	for i := 0; i < 40; i++ {
		for f := 0; f < 8; f++ {
			p := filepath.Join(dir, fmt.Sprintf("d%d", f%3), fmt.Sprintf("f%d.txt", f))
			os.MkdirAll(filepath.Dir(p), 0o755)
			old, _ := os.ReadFile(p)
			next := append(old, textData(r.Uint64(), 200+r.IntN(3000))...)
			if i == 20 {
				next = textData(r.Uint64(), 40<<10) // a larger one, with no base to speak of
			}
			os.WriteFile(p, next, 0o644)
		}
		git("add", "-A")
		git("commit", "-q", "-m", "c"+strconv.Itoa(i))
	}
	for _, cfg := range [][]string{{"repack", "-adf", "-q"}, {"repack", "-ad", "-q", "--window=0"}, {"repack", "-adf", "-q", "--no-write-bitmap-index", "--depth=3"}} {
		git(cfg...)
		packs, _ := filepath.Glob(filepath.Join(dir, ".git", "objects", "pack", "*.pack"))
		if len(packs) != 1 {
			t.Fatalf("%v: %d packs", cfg, len(packs))
		}
		data, err := os.ReadFile(packs[0])
		if err != nil {
			t.Fatal(err)
		}
		idx, err := os.ReadFile(strings.TrimSuffix(packs[0], ".pack") + ".idx")
		if err != nil {
			t.Fatal(err)
		}
		n := int(binary.BigEndian.Uint32(idx[8+255*4:]))
		offs := idx[8+1024+n*24 : 8+1024+n*28]
		var want []int64
		for i := 0; i < n; i++ {
			want = append(want, int64(binary.BigEndian.Uint32(offs[i*4:])))
		}
		sort.Slice(want, func(i, j int) bool { return want[i] < want[j] })
		c := NewChunker(FileCDC)
		var got []int64
		err = c.streamGitPack(data[:12], bytes.NewReader(data[12:]), nil, func([]byte, []StreamRange) error { return nil },
			func(start, end int64) { got = append(got, start) }, nil)
		if err != nil {
			t.Fatal(err)
		}
		if fmt.Sprint(got) != fmt.Sprint(want) {
			t.Fatalf("%v: entries at %v, git's index has %v", cfg, got, want)
		}
		cs := gpkCut(t, c, data, nil)
		t.Logf("%v: %d objects, %d bytes, %d chunks", cfg, n, len(data), len(cs))
	}
}

func BenchmarkGitPackCut(b *testing.B) {
	pack, _, _ := gpkPack(gpkObjects(8, 20000))
	c := NewChunker(FileCDC)
	buf := make([]byte, 0, c.StreamBufLen())
	b.SetBytes(int64(len(pack)))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		c.StreamParts(bytes.NewReader(pack), buf, func([]byte, []StreamRange) error { return nil })
	}
}

func BenchmarkGitPackCutFastCDC(b *testing.B) {
	pack, _, _ := gpkPack(gpkObjects(8, 20000))
	c := NewChunker(FileCDC)
	buf := make([]byte, 0, c.StreamBufLen())
	b.SetBytes(int64(len(pack)))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		c.StreamBuf(bytes.NewReader(pack), buf, func([]byte) error { return nil })
	}
}
