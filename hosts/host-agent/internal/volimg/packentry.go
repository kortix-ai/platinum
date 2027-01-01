package volimg

import (
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"sync/atomic"

	"github.com/klauspost/compress/zlib"
)

// Content-aware cutting of git packfiles.
//
// A pack (.git/objects/pack/*.pack) is a 12 byte header, then one entry per
// object (a type and size header, a delta base for the delta types, and the
// object's zlib stream), then a 20 byte SHA-1 trailer. The zlib streams are
// already compressed, so zstd gains nothing on them, and FastCDC over the
// pack's bytes deduplicates only the runs of entries two packs share
// byte for byte. Git copies an object's zlib stream from pack to pack
// unchanged, so repositories that reach two volumes by different routes (a
// clone of a branch and a clone of all of them, a clone and a fetch of the
// rest, workspaces of one repository made at different times) share most of
// their streams, but not their bytes: an ofs-delta entry names its base by
// the distance back to it, which changes whenever the entries in between
// do, so one changed distance anywhere in a chunk makes the whole chunk new.
//
// This cutter makes every chunk a run of whole entries, cut where the
// entries say rather than where the bytes do (an entry's identity is its
// type, its inflated size and the Adler-32 its zlib stream ends with), and
// takes the distances out of the chunks. A chunk is a list of ranges of the
// file, which the recipe maps back to their place with a span each: the
// entries' bytes without their ofs-delta distances, and, separately, the
// distances themselves, gathered a few KiB at a time. The same entries in
// the same order are the same chunk in any pack, whatever sits between them
// and wherever their bases are. Nothing is inflated, rewritten or
// reconstructed: a chunk is the file's own bytes, in file order, minus the
// ranges that went to the distance chunks, so reading a block back is the
// existing span copy, and the commit's check of every block against the image
// (chunkWriter.check) verifies it as it does any chunk. Parsing only decides where
// to cut: a stream that is not a pack, or stops being one (a damaged or
// partial file, an entry that does not inflate to its declared size, a
// stream the commit changed only in part), is cut with FastCDC from the
// entry where the parse failed on.
//
// The cost is spans: a group of entries with distances takes two more spans
// per distance in the recipes of the blocks it lies in. A group whose entries
// are too small for that to pay (under gitPackMinSplit bytes per distance) is
// kept whole, distances and all.
//
// The cut parameters are part of the volume format as the gear table is: a
// chunk is deduplicated by its sha, so every host must cut a pack the same
// way. TestGitPackCutGolden pins them.

// GitPackCDC are the bounds the entries of a pack are grouped into chunks
// with: a chunk may end after an entry once it holds Min bytes, with
// probability proportional to the entry's stored length (so a chunk holds
// Avg bytes on average, however the entry sizes are distributed), and ends
// before an entry that would take it past Max. An entry longer than Max is
// cut with FastCDC.
var GitPackCDC = CDCParams{Min: 4 << 10, Avg: 32 << 10, Max: 256 << 10}

const (
	gitPackHeaderLen = 12
	// gitPackGulp bounds one read from the stream.
	gitPackGulp = 256 << 10
	// gitPackDistChunk is about how many bytes of ofs-delta distances make
	// a chunk of their own (a distance is 1 to 3 bytes: one chunk covers
	// some hundred KiB of a pack).
	gitPackDistChunk = 2 << 10
	// A pack may inflate to gitPackInflateFree bytes and gitPackInflateRatio
	// times the bytes read (git packs inflate to about twice their size).
	gitPackInflateFree  = 16 << 20
	gitPackInflateRatio = 16
)

// gitPackMinSplit: a group of entries has its distances taken out only when
// it has at least this many bytes per distance.
var gitPackMinSplit = 256

// errGitPackShape reports a stream the pack parser cannot follow.
var errGitPackShape = errors.New("volimg: not a git pack entry")

// StreamRange is a range of the bytes StreamParts reads.
type StreamRange struct{ Off, Len int64 }

// isGitPackHeader reports whether head begins a pack the parser follows:
// "PACK", version 2 or 3, at least one object.
func isGitPackHeader(head []byte) bool {
	if len(head) < gitPackHeaderLen || string(head[:4]) != "PACK" {
		return false
	}
	v := binary.BigEndian.Uint32(head[4:8])
	return (v == 2 || v == 3) && binary.BigEndian.Uint32(head[8:12]) > 0
}

// StreamParts is StreamBuf for a file's bytes: it cuts a git pack at its
// entry boundaries with the distances taken out (see above) and anything
// else with FastCDC, and calls fn with each chunk's bytes and the ranges of
// the stream they are, in order. A chunk is at most c's Max bytes. The ranges
// of all the chunks are the stream, each byte in exactly one. fn's arguments
// are only valid during the call.
func (c *Chunker) StreamParts(r io.Reader, buf []byte, fn func(raw []byte, from []StreamRange) error) error {
	return c.StreamPartsBudget(r, buf, nil, fn)
}

// StreamPartsBudget is StreamParts taking the spans it may add by taking
// distances out of chunks (two for each) from budget, which it shares with
// other streams: once it is spent, packs are cut with their distances in.
func (c *Chunker) StreamPartsBudget(r io.Reader, buf []byte, budget *atomic.Int64, fn func(raw []byte, from []StreamRange) error) error {
	var head [gitPackHeaderLen]byte
	n, err := io.ReadFull(r, head[:])
	if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
		return err
	}
	if n < gitPackHeaderLen || !isGitPackHeader(head[:]) {
		return c.streamBytes(io.MultiReader(bytes.NewReader(head[:n]), r), 0, buf, fn)
	}
	return c.streamGitPack(head[:], r, buf, fn, nil, budget)
}

// streamBytes cuts r with FastCDC; its first byte is at stream offset off.
func (c *Chunker) streamBytes(r io.Reader, off int64, buf []byte, fn func([]byte, []StreamRange) error) error {
	var one [1]StreamRange
	return c.StreamBuf(r, buf, func(ch []byte) error {
		one[0] = StreamRange{off, int64(len(ch))}
		off += int64(len(ch))
		return fn(ch, one[:])
	})
}

// gitPackEnt is a parsed entry no chunk has taken yet.
type gitPackEnt struct {
	start, end int  // in buf
	xs, xe     int  // an ofs-delta's distance, in buf (xs == xe for none)
	cut        bool // the entry's identity allows a chunk to end after it
}

type gitPackIn struct {
	c     *Chunker
	r     io.Reader
	fn    func([]byte, []StreamRange) error
	stop  error // fn or the stream failed: the parse stops with it
	buf   []byte
	pos   int          // the parse cursor in buf: bytes before it are parsed
	start int          // where the entry being parsed begins in buf
	ents  []gitPackEnt // the entries of buf[:start], none of them cut yet
	scan  int          // ents before it are not cuts
	eof   bool
	big   bool // the entry being parsed is longer than max: FastCDC cuts it
	min   int
	avg   int
	max   int
	off   int64 // stream offset of buf[0]
	// inflated is what the entries parsed so far inflated to.
	inflated int64
	chunk    []byte
	from     []StreamRange
	dist     []byte        // distances waiting for a chunk
	distAt   []StreamRange // and where they are in the stream
	budget   *atomic.Int64 // spans left to add (nil: no bound)
	// entries is a test hook: every entry's offsets.
	entries func(start, end int64)
}

func (c *Chunker) streamGitPack(head []byte, r io.Reader, buf []byte, fn func([]byte, []StreamRange) error, entries func(start, end int64), budget *atomic.Int64) error {
	p := GitPackCDC
	s := &gitPackIn{c: c, r: r, fn: fn, min: p.Min, avg: p.Avg, max: min(p.Max, c.p.Max), entries: entries, budget: budget}
	if cap(buf) < 2*c.p.Max {
		buf = make([]byte, 0, 2*c.p.Max)
	}
	s.buf = append(buf[:0], head...)
	s.pos = gitPackHeaderLen
	// The header is a chunk of its own: it holds the object count, so
	// folding it into the first entries' chunk would make that chunk differ
	// between packs that share them.
	s.emit(gitPackHeaderLen)
	if s.stop != nil {
		return s.stop
	}
	count := binary.BigEndian.Uint32(head[8:12])
	var zr io.ReadCloser
	for i := uint32(0); i < count; i++ {
		var err error
		zr, err = s.entry(zr)
		if s.stop != nil {
			return s.stop
		}
		if err != nil {
			// What is not a whole entry, and what follows, is cut as bytes.
			return s.rest()
		}
	}
	// The trailer, and whatever follows it (a stream is a whole number of
	// units, so a pack is followed by zero padding), is cut as bytes.
	return s.rest()
}

// rest cuts the entries parsed so far, and then what is left of the stream
// with FastCDC.
func (s *gitPackIn) rest() error {
	s.settle(true)
	s.flushDist()
	if s.stop != nil {
		return s.stop
	}
	tail := append([]byte(nil), s.buf...)
	s.buf = s.buf[:0]
	return s.c.streamBytes(io.MultiReader(bytes.NewReader(tail), s.r), s.off, s.buf, s.fn)
}

// send hands fn a chunk and the stream ranges it is.
func (s *gitPackIn) send(raw []byte, from []StreamRange) bool {
	if s.stop != nil {
		return false
	}
	if err := s.fn(raw, from); err != nil {
		s.stop = err
		return false
	}
	return true
}

// emit hands buf[:n] to fn as a chunk and drops it from buf. The entries in
// it must already be gone from ents.
func (s *gitPackIn) emit(n int) {
	if n <= 0 {
		return
	}
	s.from = append(s.from[:0], StreamRange{s.off, int64(n)})
	if s.send(s.buf[:n], s.from) {
		s.drop(n)
	}
}

func (s *gitPackIn) drop(n int) {
	rest := copy(s.buf, s.buf[n:])
	s.buf = s.buf[:rest]
	s.pos -= n
	s.start = max(s.start-n, 0)
	s.off += int64(n)
}

// emitEnts cuts a chunk of the first n entries: their bytes, with the
// distances of their ofs-delta entries in chunks of their own when the
// entries are big enough to be worth the spans.
func (s *gitPackIn) emitEnts(n int) {
	end := s.ents[n-1].end
	dists := 0
	for _, e := range s.ents[:n] {
		if e.xe > e.xs {
			dists++
		}
	}
	if dists == 0 || end < dists*gitPackMinSplit || (s.budget != nil && s.budget.Add(-int64(2*dists)) < 0) {
		s.emit(end)
	} else {
		s.chunk, s.from = s.chunk[:0], s.from[:0]
		at := 0 // where the run of bytes that stay begins
		for _, e := range s.ents[:n] {
			if e.xe == e.xs {
				continue
			}
			s.chunk = append(s.chunk, s.buf[at:e.xs]...)
			if e.xs > at {
				s.from = append(s.from, StreamRange{s.off + int64(at), int64(e.xs - at)})
			}
			s.dist = append(s.dist, s.buf[e.xs:e.xe]...)
			s.distAt = append(s.distAt, StreamRange{s.off + int64(e.xs), int64(e.xe - e.xs)})
			at = e.xe
		}
		s.chunk = append(s.chunk, s.buf[at:end]...)
		if end > at {
			s.from = append(s.from, StreamRange{s.off + int64(at), int64(end - at)})
		}
		if !s.send(s.chunk, s.from) {
			return
		}
		s.drop(end)
		if len(s.dist) >= gitPackDistChunk {
			s.flushDist()
		}
	}
	if s.stop != nil {
		return
	}
	k := copy(s.ents, s.ents[n:])
	s.ents = s.ents[:k]
	for i := range s.ents {
		s.ents[i].start -= end
		s.ents[i].end -= end
		s.ents[i].xs -= end
		s.ents[i].xe -= end
	}
	s.scan = 0
}

// flushDist cuts the waiting distances as a chunk.
func (s *gitPackIn) flushDist() {
	if len(s.dist) == 0 || s.stop != nil {
		return
	}
	s.send(s.dist, s.distAt)
	s.dist, s.distAt = s.dist[:0], s.distAt[:0]
}

// settle cuts the entries that are parsed into chunks as far as it can tell
// where the cuts are; with final, it cuts all of them, and what is left of
// buf starts with the unparsed.
func (s *gitPackIn) settle(final bool) {
	for s.stop == nil && s.scan < len(s.ents) {
		i := s.scan
		e := s.ents[i]
		// The chunk is buf[:e.end]: its entries are at the front of ents.
		cut := false
		if i+1 < len(s.ents) {
			next := s.ents[i+1]
			cut = e.end+(next.end-next.start) > s.max
		} else if !final {
			return // the entry after decides whether this one ends the chunk
		}
		if e.cut && e.end >= s.min {
			cut = true
		}
		if final && i == len(s.ents)-1 {
			cut = true
		}
		if !cut {
			s.scan++
			continue
		}
		s.emitEnts(i + 1)
	}
}

// more reads the next bytes of the stream into buf. It is called when the
// parse has consumed all of buf.
func (s *gitPackIn) more() error {
	if s.stop != nil {
		return s.stop
	}
	if s.eof {
		return io.EOF
	}
	if !s.big && s.pos-s.start >= s.max {
		// The entry is longer than a chunk may be: the entries before it
		// are chunks, and it is cut as bytes from here on.
		s.big = true
		s.settle(true)
		if s.stop != nil {
			return s.stop
		}
	}
	for s.big && s.pos >= s.c.p.Max {
		s.emit(s.c.Cut(s.buf[:s.pos]))
		if s.stop != nil {
			return s.stop
		}
	}
	for {
		if cap(s.buf)-len(s.buf) < gitPackGulp/4 {
			nb := make([]byte, len(s.buf), max(2*cap(s.buf), len(s.buf)+gitPackGulp))
			copy(nb, s.buf)
			s.buf = nb
		}
		room := s.buf[len(s.buf):cap(s.buf)]
		if len(room) > gitPackGulp {
			room = room[:gitPackGulp]
		}
		n, err := s.r.Read(room)
		s.buf = s.buf[:len(s.buf)+n]
		if err == io.EOF {
			s.eof = true
			if n == 0 {
				return io.EOF
			}
			return nil
		}
		if err != nil {
			s.stop = err
			return err
		}
		if n > 0 {
			return nil
		}
	}
}

func (s *gitPackIn) ReadByte() (byte, error) {
	if s.pos >= len(s.buf) {
		if err := s.more(); err != nil {
			return 0, err
		}
	}
	b := s.buf[s.pos]
	s.pos++
	return b, nil
}

func (s *gitPackIn) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if s.pos >= len(s.buf) {
		if err := s.more(); err != nil {
			return 0, err
		}
	}
	n := copy(p, s.buf[s.pos:])
	s.pos += n
	return n, nil
}

// skip consumes n bytes.
func (s *gitPackIn) skip(n int) error {
	for n > 0 {
		if s.pos >= len(s.buf) {
			if err := s.more(); err != nil {
				return err
			}
		}
		k := min(n, len(s.buf)-s.pos)
		s.pos += k
		n -= k
	}
	return nil
}

// entry parses one pack entry and settles the chunks. zr is the recycled
// inflater.
func (s *gitPackIn) entry(zr io.ReadCloser) (io.ReadCloser, error) {
	s.start = s.pos
	c, err := s.ReadByte()
	if err != nil {
		return zr, errGitPackShape
	}
	typ := (c >> 4) & 7
	size := uint64(c & 15)
	shift := uint(4)
	for c&0x80 != 0 {
		if c, err = s.ReadByte(); err != nil || shift > 56 {
			return zr, errGitPackShape
		}
		size |= uint64(c&0x7f) << shift
		shift += 7
	}
	xs := s.pos
	switch typ {
	case 1, 2, 3, 4:
	case 6: // ofs-delta: the base's distance back, 1 to 9 bytes
		for n := 0; ; n++ {
			if c, err = s.ReadByte(); err != nil || n > 8 {
				return zr, errGitPackShape
			}
			if c&0x80 == 0 {
				break
			}
		}
	case 7: // ref-delta: the base's object id
		if err := s.skip(20); err != nil {
			return zr, errGitPackShape
		}
		xs = s.pos
	default:
		return zr, errGitPackShape
	}
	xe := s.pos
	if typ == 7 {
		xe = xs
	}
	// The guest wrote these bytes: inflating them is bounded by what the
	// stream so far could plausibly hold, so a few KiB that inflate to GiB
	// are cut as bytes.
	if size > uint64(max(gitPackInflateFree+gitPackInflateRatio*(s.off+int64(s.pos))-s.inflated, 0)) {
		return zr, errGitPackShape
	}
	if zr == nil {
		zr, err = zlib.NewReader(s)
	} else {
		err = zr.(zlib.Resetter).Reset(s, nil)
	}
	if err != nil {
		return zr, errGitPackShape
	}
	n, err := io.Copy(io.Discard, io.LimitReader(zr, int64(size)+1))
	if err != nil || uint64(n) != size {
		return zr, errGitPackShape
	}
	s.inflated += int64(size)
	end := s.pos
	if s.entries != nil {
		s.entries(s.off+int64(s.start), s.off+int64(end))
	}
	clen := end - s.start
	if s.big || clen > s.max {
		// An entry longer than a chunk may be: the entries before it are
		// chunks, and its bytes are cut as bytes, through its end.
		if !s.big {
			s.settle(true)
		}
		s.big = false
		for s.pos > 0 && s.stop == nil {
			s.emit(s.c.Cut(s.buf[:s.pos]))
		}
		return zr, nil
	}
	s.ents = append(s.ents, gitPackEnt{start: s.start, end: end, xs: xs, xe: xe,
		cut: gitPackCutAfter(typ, size, s.buf[end-4:end], clen-(xe-xs), max(s.avg-s.min, 1))})
	s.settle(false)
	return zr, nil
}

// gitPackCutAfter decides from an entry alone whether a chunk may end after
// it: with probability clen/span, and always for an entry of span bytes or
// more. adler is the entry's zlib trailer, the Adler-32 of its inflated
// bytes.
func gitPackCutAfter(typ byte, size uint64, adler []byte, clen, span int) bool {
	x := uint64(binary.BigEndian.Uint32(adler))<<32 | size&0xffffffff
	x ^= uint64(typ) * 0x9e3779b97f4a7c15
	x = (x ^ (x >> 30)) * 0xbf58476d1ce4e5b9
	x = (x ^ (x >> 27)) * 0x94d049bb133111eb
	x ^= x >> 31
	return (x >> 32) < (uint64(clen)<<32)/uint64(span)
}
