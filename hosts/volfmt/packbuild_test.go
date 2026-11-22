package volfmt

import (
	"bytes"
	"crypto/sha256"
	"encoding"
	"encoding/binary"
	"math/rand"
	"testing"

	"github.com/klauspost/compress/zstd"
)

// refPack builds a pack the way the builder always has: frames of whole
// chunks gathered to the target, each EncodeFrame'd, then the footer.
func refPack(target int, chunks [][]byte, level zstd.EncoderLevel) []byte {
	var frames [][]byte
	var open []byte
	type ent struct {
		sha     SHA
		frame   int
		at, raw int
	}
	var ents []ent
	seen := map[SHA]bool{}
	for _, c := range chunks {
		h := Sum(c)
		if seen[h] {
			continue
		}
		seen[h] = true
		ents = append(ents, ent{h, len(frames), len(open), len(c)})
		open = append(open, c...)
		if len(open) >= target {
			frames, open = append(frames, open), nil
		}
	}
	if len(open) > 0 {
		frames = append(frames, open)
	}
	var body []byte
	type fr struct{ off, stored, raw int }
	frs := make([]fr, len(frames))
	for i, f := range frames {
		enc := EncodeFrame(f, level)
		frs[i] = fr{len(body), len(enc), len(f)}
		body = append(body, enc...)
	}
	le := binary.LittleEndian
	start := len(body)
	b := append(body, magicPackFooter[:]...)
	b = le.AppendUint16(b, 1)
	b = le.AppendUint16(b, 0)
	b = le.AppendUint32(b, uint32(len(ents)))
	for _, e := range ents {
		f := frs[e.frame]
		b = append(b, e.sha[:]...)
		b = le.AppendUint64(b, uint64(f.off))
		b = le.AppendUint32(b, uint32(f.stored))
		b = le.AppendUint32(b, uint32(f.raw))
		b = le.AppendUint32(b, uint32(e.at))
		b = le.AppendUint32(b, uint32(e.raw))
	}
	b = le.AppendUint32(b, uint32(len(b)-start))
	return append(b, magicPackEnd[:]...)
}

func testChunks(r *rand.Rand, kind string, n int) [][]byte {
	var out [][]byte
	for i := 0; i < n; i++ {
		c := make([]byte, 1+r.Intn(70<<10))
		switch kind {
		case "random":
			r.Read(c)
		case "text":
			for j := range c {
				c[j] = "lorem ipsum dolor sit amet, consectetur\n"[(j+i)%40]
			}
		case "mixed":
			if i%2 == 0 {
				r.Read(c)
			} else {
				for j := range c {
					c[j] = byte(j % 7)
				}
			}
		case "envelope": // raw bytes that start with the envelope magic
			r.Read(c)
			if len(c) >= 4 {
				copy(c, envelope[:])
			}
		}
		out = append(out, c)
		if i%9 == 4 {
			out = append(out, c) // a repeat: stored once
		}
	}
	return out
}

// Add and AddRef build packs byte for byte as the builder always did, at
// any frame target; AddRef's incompressible hint changes only frames that
// would have compressed, which then read back the same.
func TestPackBuilderBytesUnchanged(t *testing.T) {
	r := rand.New(rand.NewSource(5))
	for _, kind := range []string{"random", "text", "mixed", "envelope"} {
		for _, target := range []int{1, 4 << 10, 100 << 10, FrameTarget, 4 << 20} {
			chunks := testChunks(r, kind, 40)
			want := refPack(target, chunks, zstd.SpeedDefault)
			for _, mode := range []string{"add", "ref", "parts", "add-parts"} {
				p := newPackBuilder(target)
				for _, c := range chunks {
					if mode == "add" || mode == "add-parts" {
						p.Add(Sum(c), c)
					} else {
						p.AddRef(Sum(c), c, false)
					}
				}
				body, sha, refs := finishBoth(p, mode == "parts" || mode == "add-parts")
				if !bytes.Equal(body, want) || sha != Sum(want) {
					t.Fatalf("%s target %d %s: pack differs from the reference", kind, target, mode)
				}
				checkRefs(t, body, sha, refs, chunks)
			}
			p := newPackBuilder(target)
			for _, c := range chunks {
				p.AddRef(Sum(c), c, true)
			}
			body, sha, refs := finishBoth(p, target%2 == 0)
			if sha != Sum(body) {
				t.Fatalf("%s target %d hinted: sha is not the body's", kind, target)
			}
			if kind == "random" && !bytes.Equal(body, want) {
				t.Fatalf("random target %d hinted: pack differs from the reference", target)
			}
			checkRefs(t, body, sha, refs, chunks)
		}
	}
}

// finishBoth finishes p whole or in parts, returning the body either way.
func finishBoth(p *PackBuilder, parts bool) ([]byte, SHA, []ChunkRef) {
	if !parts {
		return p.FinishAt(zstd.SpeedDefault)
	}
	segs, sha, refs := p.FinishParts(zstd.SpeedDefault)
	return bytes.Join(segs, nil), sha, refs
}

func checkRefs(t *testing.T, body []byte, sha SHA, refs []ChunkRef, chunks [][]byte) {
	t.Helper()
	foot, err := DecodePackFooter(body)
	if err != nil || len(foot) != len(refs) {
		t.Fatalf("footer: %d of %d, %v", len(foot), len(refs), err)
	}
	by := map[SHA]ChunkRef{}
	for _, r := range refs {
		if r.Pack != sha {
			t.Fatal("ref names another pack")
		}
		by[r.Sha] = r
	}
	for _, c := range chunks {
		r, ok := by[Sum(c)]
		if !ok {
			t.Fatal("chunk has no ref")
		}
		fr, err := DecodeFrame(r, body[r.Off:r.Off+uint64(r.Stored)])
		if err != nil {
			t.Fatal(err)
		}
		got, err := ChunkOf(r, fr)
		if err != nil || !bytes.Equal(got, c) {
			t.Fatalf("chunk reads back wrong: %v", err)
		}
	}
}

// KnownPrefix gives the body's own sha, resumed from the prefix's state
// when the pack is exactly the prefix's pieces, hashed whole otherwise.
func TestPackBuilderKnownPrefix(t *testing.T) {
	r := rand.New(rand.NewSource(9))
	raw := make([]byte, 1<<20)
	r.Read(raw)
	h := sha256.New()
	h.Write(raw)
	state, _ := h.(encoding.BinaryMarshaler).MarshalBinary()
	cuts := NewChunker(FileCDC).Split(raw)
	parts := false
	build := func(skip int, hint bool, extra []byte) ([]byte, SHA) {
		p := NewPackBuilder()
		p.KnownPrefix(raw, state)
		off := 0
		for i, n := range cuts {
			if i != skip {
				p.AddRef(Sum(raw[off:off+n]), raw[off:off+n], hint)
			}
			off += n
		}
		if extra != nil {
			p.AddRef(Sum(extra), extra, hint)
		}
		body, sha, _ := finishBoth(p, parts)
		return body, sha
	}
	for _, c := range []struct {
		name  string
		skip  int
		hint  bool
		extra []byte
	}{
		{"whole, hinted", -1, true, nil},
		{"whole, sampled", -1, false, nil},
		{"a piece left out", 3, true, nil},
		{"a chunk after it", -1, true, []byte("more bytes after the prefix")},
	} {
		for _, parts = range []bool{false, true} {
			body, sha := build(c.skip, c.hint, c.extra)
			if sha != Sum(body) {
				t.Fatalf("%s parts=%v: sha %s is not the body's %s", c.name, parts, sha, Sum(body))
			}
			if c.skip < 0 && c.extra == nil && !bytes.Equal(body[:len(raw)], raw) {
				t.Fatalf("%s parts=%v: frames are not the raw bytes", c.name, parts)
			}
		}
	}
	// pieces copied by Add are not the prefix's memory: hashed whole
	p := NewPackBuilder()
	p.KnownPrefix(raw, state)
	off := 0
	for _, n := range cuts {
		p.Add(Sum(raw[off:off+n]), raw[off:off+n])
		off += n
	}
	body, sha, _ := p.FinishAt(zstd.SpeedDefault)
	if sha != Sum(body) {
		t.Fatal("copied pieces: wrong sha")
	}
}

func BenchmarkPackRandom(b *testing.B) {
	raw := make([]byte, 1<<20)
	rand.New(rand.NewSource(1)).Read(raw)
	cuts := NewChunker(FileCDC).Split(raw)
	shas := make([]SHA, len(cuts))
	off := 0
	for i, n := range cuts {
		shas[i] = Sum(raw[off : off+n])
		off += n
	}
	h := sha256.New()
	h.Write(raw)
	state, _ := h.(encoding.BinaryMarshaler).MarshalBinary()
	for _, mode := range []string{"add", "ref", "ref-hint-prefix", "parts-hint-prefix"} {
		b.Run(mode, func(b *testing.B) {
			b.SetBytes(int64(len(raw)))
			for i := 0; i < b.N; i++ {
				p := NewPackBuilder()
				if mode == "ref-hint-prefix" || mode == "parts-hint-prefix" {
					p.KnownPrefix(raw, state)
				}
				off := 0
				for j, n := range cuts {
					switch mode {
					case "add":
						p.Add(shas[j], raw[off:off+n])
					case "ref":
						p.AddRef(shas[j], raw[off:off+n], false)
					default:
						p.AddRef(shas[j], raw[off:off+n], true)
					}
					off += n
				}
				if mode == "parts-hint-prefix" {
					p.FinishParts(zstd.SpeedDefault)
				} else {
					p.FinishAt(zstd.SpeedDefault)
				}
			}
		})
	}
}
