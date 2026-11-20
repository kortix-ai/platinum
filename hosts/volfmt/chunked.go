package volfmt

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"sort"
	"sync"

	"github.com/klauspost/compress/zstd"
)

// Volume format 2: chunked block storage.
//
// The image, its map segments and its file index are the same in both
// formats: a map still names each 1 MiB image block by the sha256 of its
// bytes, and L1, the L2, the merge and the gateway still deal in whole
// blocks. What changes is how a block is stored. Format 1 stores the block
// whole, at blocks/<sha>. Format 2 stores a recipe at recipes/<sha>: the
// block as spans of chunks, each chunk a slice of a pack, packs/<packsha>.
//
// A writer cuts the chunks so that the same file content becomes the same
// chunks whatever the image around it: a file's data is cut with FastCDC
// along the file (across 1 MiB block boundaries), and everything else
// (ext4 metadata) in 64 KiB-aligned pieces. Chunks are named by the sha256
// of their bytes and deduplicated per org through the control plane's chunk
// catalog, so ten sessions that write the same files store them once
// whatever order they wrote them in.
//
// A reader that finds no blocks/<sha> reads recipes/<sha>, fetches the
// chunks (ranged GETs of the packs, adjacent chunks in one request),
// verifies each chunk's sha, assembles the block and verifies the block's
// sha. A block either format stored reads the same, so a format 2 volume may
// hold format 1 blocks (the empty image's, the gateway's, a merge's).
//
// GC keeps a pack while a retained recipe names it, and a recipe while a
// retained map names its block (apps/api/src/vol/sweep.ts).

const (
	KindRecipes Kind = "recipes"
	KindPacks   Kind = "packs"
)

// FormatChunked is the volume format_version of chunked block storage.
const FormatChunked = 2

var (
	magicRecipe     = [4]byte{'P', 'T', 'V', 'R'}
	magicPackFooter = [4]byte{'P', 'T', 'P', 'F'}
	magicPackEnd    = [4]byte{'P', 'T', 'P', 'K'}
)

const (
	recipeChunkLen = 32 + 4 + 8 + 4 + 4 + 4 + 4
	recipeSpanLen  = 16
	// MaxChunkRaw bounds one chunk: FileCDC.Max, a metadata piece (64 KiB),
	// with room for parameters to grow.
	MaxChunkRaw = 4 << 20
	// PackTarget is how many raw bytes a writer puts in a pack before it
	// starts the next one: a big commit is a few hundred PUTs, and a pack
	// whose chunks mostly died costs little to keep.
	PackTarget = 8 << 20
	// FrameTarget is how many raw bytes of new chunks a writer compresses
	// together: zstd needs context, and a lone 16 KiB chunk of text
	// compresses to a third less than the same bytes inside a 256 KiB frame.
	// A read fetches and decompresses the whole frame of the chunk it needs.
	FrameTarget = 256 << 10
	// maxFrameRaw bounds a decoded frame.
	maxFrameRaw = FrameTarget + MaxChunkRaw
	// maxRecipeChunks bounds a decoded recipe's packs and chunks: one
	// per 256 bytes of the block, far above what FileCDC cuts (a span ends
	// at a chunk cut or a 4 KiB unit) and still small.
	maxRecipeChunks = BlockSize / 256
	// maxRecipeSpans bounds a decoded recipe's spans: one per 32 bytes of
	// the block. A git pack's ofs-delta entries each take two (packentry.go),
	// and a block of small ones holds a few thousand; a block of pieces or
	// file data stays under maxRecipeChunks.
	maxRecipeSpans = BlockSize / 32
)

// ChunkRef locates one chunk: its sha, the frame that holds it (Stored
// bytes at Off in Pack, FrameRaw bytes once decoded) and where it is in the
// decoded frame (Raw bytes at At).
type ChunkRef struct {
	Sha      SHA
	Pack     SHA
	Off      uint64
	Stored   uint32
	FrameRaw uint32
	At       uint32
	Raw      uint32
}

// frameKey names a frame: a pack and an offset in it.
type frameKey struct {
	pack SHA
	off  uint64
}

func (c ChunkRef) frame() frameKey { return frameKey{c.Pack, c.Off} }

// RecipeSpan is one run of a block: Len bytes at Off in the block are the
// bytes at ChunkOff in chunk Chunk. Bytes no span covers are zero.
type RecipeSpan struct {
	Off, Len, Chunk, ChunkOff uint32
}

// Recipe is a block stored in format 2.
type Recipe struct {
	Chunks []ChunkRef
	Spans  []RecipeSpan
	// fromBundle: this recipe was read out of a recipe bundle, which is a
	// hint (the block's own object is the truth). A read of its block follows
	// it without restoring packs and drops it if it does not assemble the
	// block (assembleBlock). Never encoded.
	fromBundle bool
}

// Validate checks a recipe's internal consistency.
func (r *Recipe) Validate() error {
	if len(r.Chunks) > maxRecipeChunks || len(r.Spans) > maxRecipeSpans {
		return errors.New("volfmt: recipe too large")
	}
	for _, c := range r.Chunks {
		if err := c.validate(); err != nil {
			return err
		}
	}
	var end uint32
	for i, s := range r.Spans {
		if s.Len == 0 || s.Off < end || uint64(s.Off)+uint64(s.Len) > BlockSize || int(s.Chunk) >= len(r.Chunks) {
			return fmt.Errorf("volfmt: recipe span %d out of range", i)
		}
		if uint64(s.ChunkOff)+uint64(s.Len) > uint64(r.Chunks[s.Chunk].Raw) {
			return fmt.Errorf("volfmt: recipe span %d past its chunk", i)
		}
		end = s.Off + s.Len
	}
	return nil
}

func (c ChunkRef) validate() error {
	if c.Raw == 0 || c.Raw > MaxChunkRaw || c.Stored == 0 || c.Stored > maxObject ||
		c.FrameRaw == 0 || c.FrameRaw > maxFrameRaw || uint64(c.At)+uint64(c.Raw) > uint64(c.FrameRaw) {
		return errors.New("volfmt: chunk ref out of range")
	}
	return nil
}

// Packs returns the distinct packs a recipe names, sorted.
func (r *Recipe) Packs() []SHA {
	seen := make(map[SHA]bool, 4)
	var out []SHA
	for _, c := range r.Chunks {
		if !seen[c.Pack] {
			seen[c.Pack] = true
			out = append(out, c.Pack)
		}
	}
	sort.Slice(out, func(i, j int) bool { return bytes.Compare(out[i][:], out[j][:]) < 0 })
	return out
}

// EncodeRecipe serialises a recipe:
//
//	"PTVR" · u16 version=1 · u16 flags=0
//	u32 nPacks  · nPacks × pack sha
//	u32 nChunks · nChunks × { chunk sha · u32 pack · u64 off · u32 stored · u32 frameRaw · u32 at · u32 raw }
//	u32 nSpans  · nSpans  × { u32 off · u32 len · u32 chunk · u32 chunkOff }
//
// Packs are listed once each so that GC reads them without walking chunks.
func EncodeRecipe(r *Recipe) []byte {
	packs := r.Packs()
	pidx := make(map[SHA]uint32, len(packs))
	for i, p := range packs {
		pidx[p] = uint32(i)
	}
	le := binary.LittleEndian
	b := make([]byte, 0, 20+32*len(packs)+recipeChunkLen*len(r.Chunks)+recipeSpanLen*len(r.Spans))
	b = append(b, magicRecipe[:]...)
	b = le.AppendUint16(b, 1)
	b = le.AppendUint16(b, 0)
	b = le.AppendUint32(b, uint32(len(packs)))
	for _, p := range packs {
		b = append(b, p[:]...)
	}
	b = le.AppendUint32(b, uint32(len(r.Chunks)))
	for _, c := range r.Chunks {
		b = append(b, c.Sha[:]...)
		b = le.AppendUint32(b, pidx[c.Pack])
		b = le.AppendUint64(b, c.Off)
		b = le.AppendUint32(b, c.Stored)
		b = le.AppendUint32(b, c.FrameRaw)
		b = le.AppendUint32(b, c.At)
		b = le.AppendUint32(b, c.Raw)
	}
	b = le.AppendUint32(b, uint32(len(r.Spans)))
	for _, s := range r.Spans {
		b = le.AppendUint32(b, s.Off)
		b = le.AppendUint32(b, s.Len)
		b = le.AppendUint32(b, s.Chunk)
		b = le.AppendUint32(b, s.ChunkOff)
	}
	return b
}

// IsRecipe reports whether raw starts like an encoded recipe.
func IsRecipe(raw []byte) bool { return len(raw) >= 4 && bytes.Equal(raw[:4], magicRecipe[:]) }

// DecodeRecipe parses and validates a recipe.
func DecodeRecipe(raw []byte) (*Recipe, error) {
	r := &reader{b: raw}
	if !bytes.Equal(r.take(4), magicRecipe[:]) || r.u16() != 1 {
		return nil, errors.New("volfmt: bad recipe header")
	}
	r.u16() // flags
	np := r.u32()
	if np > maxRecipeChunks || uint64(np)*32 > uint64(len(r.b)) {
		return nil, errors.New("volfmt: bad recipe pack count")
	}
	packs := make([]SHA, np)
	for i := range packs {
		copy(packs[i][:], r.take(32))
	}
	nc := r.u32()
	if nc > maxRecipeChunks || uint64(nc)*recipeChunkLen > uint64(len(r.b)) {
		return nil, errors.New("volfmt: bad recipe chunk count")
	}
	rec := &Recipe{Chunks: make([]ChunkRef, nc)}
	for i := range rec.Chunks {
		var c ChunkRef
		copy(c.Sha[:], r.take(32))
		pi := r.u32()
		if pi >= np {
			return nil, errors.New("volfmt: recipe chunk names no pack")
		}
		c.Pack = packs[pi]
		c.Off, c.Stored, c.FrameRaw, c.At, c.Raw = r.u64(), r.u32(), r.u32(), r.u32(), r.u32()
		rec.Chunks[i] = c
	}
	ns := r.u32()
	if ns > maxRecipeSpans || uint64(ns)*recipeSpanLen > uint64(len(r.b)) {
		return nil, errors.New("volfmt: bad recipe span count")
	}
	rec.Spans = make([]RecipeSpan, ns)
	for i := range rec.Spans {
		rec.Spans[i] = RecipeSpan{Off: r.u32(), Len: r.u32(), Chunk: r.u32(), ChunkOff: r.u32()}
	}
	if r.err || len(r.b) != 0 {
		return nil, errors.New("volfmt: truncated recipe")
	}
	if err := rec.Validate(); err != nil {
		return nil, err
	}
	return rec, nil
}

// RecipePacks returns the pack shas an encoded (possibly enveloped) recipe
// names, without decoding its chunks: what GC reads.
func RecipePacks(blob []byte) ([]SHA, error) {
	raw, err := Decode(blob)
	if err != nil {
		return nil, err
	}
	rec, err := DecodeRecipe(raw)
	if err != nil {
		return nil, err
	}
	return rec.Packs(), nil
}

// ChunkReader fetches the raw bytes of chunks; the result is in the order of
// refs, each verified against its sha.
type ChunkReader func(ctx context.Context, refs []ChunkRef) ([][]byte, error)

// Assemble builds the block a recipe describes into buf (BlockSize bytes).
func (r *Recipe) Assemble(ctx context.Context, buf []byte, read ChunkReader) error {
	if len(buf) != BlockSize {
		return errors.New("volfmt: assemble needs a whole block")
	}
	used := make([]bool, len(r.Chunks))
	var refs []ChunkRef
	var at []int
	for _, s := range r.Spans {
		if !used[s.Chunk] {
			used[s.Chunk] = true
			refs = append(refs, r.Chunks[s.Chunk])
			at = append(at, int(s.Chunk))
		}
	}
	got, err := read(ctx, refs)
	if err != nil {
		return err
	}
	if len(got) != len(refs) {
		return errors.New("volfmt: chunk reader returned the wrong count")
	}
	data := make([][]byte, len(r.Chunks))
	for i, ci := range at {
		if len(got[i]) != int(r.Chunks[ci].Raw) {
			return fmt.Errorf("volfmt: chunk %s is %d bytes, recipe says %d", r.Chunks[ci].Sha, len(got[i]), r.Chunks[ci].Raw)
		}
		data[ci] = got[i]
	}
	clear(buf)
	for _, s := range r.Spans {
		copy(buf[s.Off:s.Off+s.Len], data[s.Chunk][s.ChunkOff:s.ChunkOff+s.Len])
	}
	return nil
}

// ---- packs ----

// PackBuilder accumulates new chunks into one pack body. Chunks are
// compressed together in frames of about FrameTarget raw bytes (each frame
// on its own, zstd-enveloped when that pays: see Encode), so a reader takes
// any chunk with one ranged GET of its frame. A footer lists the chunks, so
// a pack also describes itself. Add only collects; Finish compresses, so a
// writer seals packs off its chunking thread.
type PackBuilder struct {
	frames  [][]byte   // sealed frames, raw
	entries []ChunkRef // Off/Stored/FrameRaw set by Finish; At, Raw by Add
	frameOf []int      // entries[i]'s frame
	seen    map[SHA]bool
	open    []byte
	raw     int
	target  int
}

// NewPackBuilder starts an empty pack that frames chunks FrameTarget at a time.
func NewPackBuilder() *PackBuilder { return newPackBuilder(FrameTarget) }

func newPackBuilder(frame int) *PackBuilder {
	return &PackBuilder{seen: map[SHA]bool{}, target: max(frame, 1)}
}

// Add stores raw, whose sha256 is sha; a chunk already in the pack is not
// stored twice.
func (p *PackBuilder) Add(sha SHA, raw []byte) {
	if p.seen[sha] {
		return
	}
	p.seen[sha] = true
	if p.open == nil {
		p.open = frameBuf(p.target + len(raw))
	}
	p.entries = append(p.entries, ChunkRef{Sha: sha, At: uint32(len(p.open)), Raw: uint32(len(raw))})
	p.frameOf = append(p.frameOf, len(p.frames))
	p.open = append(p.open, raw...)
	p.raw += len(raw)
	if len(p.open) >= p.target {
		p.seal()
	}
}

func (p *PackBuilder) seal() {
	if len(p.open) > 0 {
		p.frames = append(p.frames, p.open)
		p.open = nil
	}
}

// Len is the raw bytes the pack holds so far.
func (p *PackBuilder) Len() int { return p.raw }

// Count is the number of chunks in the pack.
func (p *PackBuilder) Count() int { return len(p.entries) }

// Finish compresses the frames, appends the footer and returns the pack
// body, its sha and every chunk's ref in it.
//
//	frames · "PTPF" · u16 version=1 · u16 flags · u32 n · n × { sha · u64 off · u32 stored · u32 frameRaw · u32 at · u32 raw } · u32 footerLen · "PTPK"
func (p *PackBuilder) Finish() ([]byte, SHA, []ChunkRef) { return p.FinishAt(frameLevelTail) }

// FinishAt is Finish compressing the frames at a zstd level (see packLevel).
func (p *PackBuilder) FinishAt(level zstd.EncoderLevel) ([]byte, SHA, []ChunkRef) {
	p.seal()
	type sealed struct {
		off      uint64
		stored   uint32
		frameRaw uint32
	}
	// one allocation for the body and footer (a pack is tens of MiB)
	size := 12 + 8 + packEntryLen*len(p.entries)
	for _, f := range p.frames {
		size += len(f) + 64
	}
	body := make([]byte, 0, size)
	fr := make([]sealed, len(p.frames))
	for i, f := range p.frames {
		enc := EncodeFrame(f, level)
		fr[i] = sealed{off: uint64(len(body)), stored: uint32(len(enc)), frameRaw: uint32(len(f))}
		body = append(body, enc...)
	}
	le := binary.LittleEndian
	start := len(body)
	b := append(body, magicPackFooter[:]...)
	b = le.AppendUint16(b, 1)
	b = le.AppendUint16(b, 0) // flags
	b = le.AppendUint32(b, uint32(len(p.entries)))
	for i := range p.entries {
		e := &p.entries[i]
		f := fr[p.frameOf[i]]
		e.Off, e.Stored, e.FrameRaw = f.off, f.stored, f.frameRaw
		b = append(b, e.Sha[:]...)
		b = le.AppendUint64(b, e.Off)
		b = le.AppendUint32(b, e.Stored)
		b = le.AppendUint32(b, e.FrameRaw)
		b = le.AppendUint32(b, e.At)
		b = le.AppendUint32(b, e.Raw)
	}
	b = le.AppendUint32(b, uint32(len(b)-start))
	b = append(b, magicPackEnd[:]...)
	sha := Sum(b)
	out := make([]ChunkRef, len(p.entries))
	for i, e := range p.entries {
		e.Pack = sha
		out[i] = e
	}
	for _, f := range p.frames {
		// copied into the body (compressed or not): the buffer is free
		framePool.Put(f[:0]) //nolint:staticcheck // a slice header is fine here
	}
	p.frames = nil
	return b, sha, out
}

// framePool recycles the raw buffers frames are gathered in (a writer seals
// thousands of them per GiB).
var framePool sync.Pool

func frameBuf(n int) []byte {
	if b, ok := framePool.Get().([]byte); ok && cap(b) >= n {
		return b[:0]
	}
	return make([]byte, 0, n)
}

const packEntryLen = 32 + 8 + 4 + 4 + 4 + 4

// DecodePackFooter reads a pack's chunk list (Pack left zero).
func DecodePackFooter(body []byte) ([]ChunkRef, error) {
	if len(body) < 8 || !bytes.Equal(body[len(body)-4:], magicPackEnd[:]) {
		return nil, errors.New("volfmt: bad pack trailer")
	}
	n := int(binary.LittleEndian.Uint32(body[len(body)-8:]))
	start := len(body) - 8 - n
	if n < 12 || start < 0 {
		return nil, errors.New("volfmt: bad pack footer length")
	}
	return decodeFooter(body[start:len(body)-8], uint64(start))
}

// decodeFooter decodes a footer ("PTPF" up to its length word) that starts
// at byte start of its pack: no entry may reach past it.
func decodeFooter(foot []byte, start uint64) ([]ChunkRef, error) {
	r := &reader{b: foot}
	if !bytes.Equal(r.take(4), magicPackFooter[:]) || r.u16() != 1 {
		return nil, errors.New("volfmt: bad pack footer")
	}
	r.u16() // flags
	cnt := r.u32()
	if uint64(cnt)*packEntryLen != uint64(len(r.b)) {
		return nil, errors.New("volfmt: bad pack footer count")
	}
	out := make([]ChunkRef, cnt)
	for i := range out {
		e := &out[i]
		copy(e.Sha[:], r.take(32))
		e.Off, e.Stored, e.FrameRaw, e.At, e.Raw = r.u64(), r.u32(), r.u32(), r.u32(), r.u32()
		if e.Off+uint64(e.Stored) > start || e.validate() != nil {
			return nil, errors.New("volfmt: pack entry out of range")
		}
	}
	return out, nil
}

// DecodeFrame turns a frame's stored bytes into its raw bytes.
func DecodeFrame(ref ChunkRef, stored []byte) ([]byte, error) {
	if len(stored) != int(ref.Stored) {
		return nil, fmt.Errorf("volfmt: frame at %d of pack %s is %d bytes, want %d", ref.Off, ref.Pack, len(stored), ref.Stored)
	}
	raw, err := Decode(stored)
	if err != nil || len(raw) != int(ref.FrameRaw) {
		// Raw bytes that start with the envelope magic are always wrapped
		// by Encode, so a bare frame is only ever the frame itself.
		if len(stored) == int(ref.FrameRaw) {
			return stored, nil
		}
		return nil, fmt.Errorf("volfmt: frame at %d of pack %s does not decode to %d bytes", ref.Off, ref.Pack, ref.FrameRaw)
	}
	return raw, nil
}

// ChunkOf slices a chunk out of its decoded frame and verifies it.
func ChunkOf(ref ChunkRef, frame []byte) ([]byte, error) {
	if uint64(ref.At)+uint64(ref.Raw) > uint64(len(frame)) {
		return nil, fmt.Errorf("volfmt: chunk %s is past its frame", ref.Sha)
	}
	c := frame[ref.At : ref.At+ref.Raw]
	if Sum(c) != ref.Sha {
		return nil, fmt.Errorf("volfmt: chunk %s failed verification", ref.Sha)
	}
	return c, nil
}

// packRange is one ranged read of a pack covering one or more frames.
type packRange struct {
	pack     SHA
	off, end uint64
	refs     []int // indexes into the caller's refs
}

// Coalescing bounds for chunk reads: frames of one pack closer than
// coalesceGap are read in one request, up to coalesceMax bytes. A gap is
// worth reading through when its bytes cost less than a request's first-byte
// wait (about 8 ms, or roughly 1 MiB at one stream's rate), so the gap is
// well under that, and a range is large enough that the request's wait is a
// small part of its time yet small enough that a batch still spreads over
// many streams. They are variables only so a benchmark can sweep them.
var (
	coalesceGap uint64 = 512 << 10
	coalesceMax uint64 = 12 << 20
	// readWidth bounds the ranged GETs one ReadChunks has in flight. The
	// store's request budget (fairSem) still bounds the host as a whole.
	readWidth = 32
)

// planReads groups refs into ranged reads, pack by pack.
func planReads(refs []ChunkRef) []packRange {
	idx := make([]int, len(refs))
	for i := range idx {
		idx[i] = i
	}
	sort.Slice(idx, func(a, b int) bool {
		x, y := refs[idx[a]], refs[idx[b]]
		if c := bytes.Compare(x.Pack[:], y.Pack[:]); c != 0 {
			return c < 0
		}
		return x.Off < y.Off
	})
	var out []packRange
	for _, i := range idx {
		r := refs[i]
		end := r.Off + uint64(r.Stored)
		if n := len(out); n > 0 {
			last := &out[n-1]
			if last.pack == r.Pack && r.Off <= last.end+coalesceGap && max(end, last.end)-last.off <= coalesceMax {
				last.end = max(last.end, end)
				last.refs = append(last.refs, i)
				continue
			}
		}
		out = append(out, packRange{pack: r.Pack, off: r.Off, end: end, refs: []int{i}})
	}
	return out
}
