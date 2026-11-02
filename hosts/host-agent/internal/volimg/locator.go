package volimg

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"sort"
	"sync"
	"time"
)

// Volume format 3: packed blocks.
//
// A format 3 commit stores each changed block whole, as one chunk of its own
// frame, in packs of about PackTargetWhole raw bytes, in ascending block
// order (WriteChunked with ChunkPlanIn.Whole), and the block's recipe names
// that one chunk: every format 2 reader, the gateway, the merge and the GC
// read and keep it as any recipe. What format 3 adds is the locator: for one
// map segment, where each of its blocks sits in a pack, so a reader that
// misses a block knows where it is without a recipe GET, and reads its
// neighbours in the same ranged GET.
//
// A locator is named by the sha of the segment it describes, locs/<segsha>:
// it describes that segment's content, so a fork, and every later commit
// that keeps the segment, shares it. It is only ever a hint. Every block
// read through it is verified against the sha the map names, and a locator
// that is missing, torn or stale, or names a pack that is gone, sends the
// read to the block's recipe (or whole block) as before.
//
// GC keeps a locator while its segment is reached (apps/api/src/vol/sweep.ts).

// KindLocs holds locators.
const KindLocs Kind = "locs"

// FormatPacked is the volume format_version of packed blocks.
const FormatPacked = 3

// PackTargetWhole is how many raw bytes a format 3 writer puts in a pack:
// 16 blocks, so a cold reader's first touch of a pack brings its neighbours
// in at most a couple of requests.
const PackTargetWhole = 16 << 20

// PackFlagWhole marks a pack whose every entry is one whole block in a frame
// of its own (pack footer flags). Only such packs are ever compacted.
const PackFlagWhole = 1

var magicLocator = [4]byte{'P', 'T', 'V', 'L'}

const (
	locNone     = ^uint32(0)
	locEntryLen = 4 + 8 + 4
)

// LocEntry is where one block of a segment is: the frame of Stored bytes at
// Off in Pack, which decodes to the whole block. A zero Pack: unknown here.
type LocEntry struct {
	Pack   SHA
	Off    uint64
	Stored uint32
}

// Known reports whether the entry places its block.
func (e LocEntry) Known() bool { return !e.Pack.IsZero() }

// Ref is the entry as the chunk ref of block sha.
func (e LocEntry) Ref(sha SHA) ChunkRef {
	return ChunkRef{Sha: sha, Pack: e.Pack, Off: e.Off, Stored: e.Stored, FrameRaw: BlockSize, At: 0, Raw: BlockSize}
}

// LocEntryOf is the entry of a whole-block chunk ref; ok false for any other.
func LocEntryOf(r ChunkRef) (LocEntry, bool) {
	if r.At != 0 || r.Raw != BlockSize || r.FrameRaw != BlockSize || r.validate() != nil {
		return LocEntry{}, false
	}
	return LocEntry{Pack: r.Pack, Off: r.Off, Stored: r.Stored}, true
}

// Locator places the blocks of one map segment, by position in it.
type Locator struct {
	Entries []LocEntry
}

// Known counts the entries that place a block.
func (l *Locator) Known() int {
	n := 0
	for _, e := range l.Entries {
		if e.Known() {
			n++
		}
	}
	return n
}

// At is the entry of position i (zero past the end).
func (l *Locator) At(i int) LocEntry {
	if l == nil || i < 0 || i >= len(l.Entries) {
		return LocEntry{}
	}
	return l.Entries[i]
}

// EncodeLocator serialises a locator:
//
//	"PTVL" · u16 version=1 · u16 flags=0
//	u32 nPacks · nPacks × pack sha
//	u32 n      · n × { u32 pack (^0: none) · u64 off · u32 stored }
func EncodeLocator(l *Locator) []byte {
	pidx := map[SHA]uint32{}
	var packs []SHA
	for _, e := range l.Entries {
		if e.Known() {
			if _, ok := pidx[e.Pack]; !ok {
				pidx[e.Pack] = 0
				packs = append(packs, e.Pack)
			}
		}
	}
	sort.Slice(packs, func(i, j int) bool { return bytes.Compare(packs[i][:], packs[j][:]) < 0 })
	for i, p := range packs {
		pidx[p] = uint32(i)
	}
	le := binary.LittleEndian
	b := make([]byte, 0, 16+32*len(packs)+locEntryLen*len(l.Entries))
	b = append(b, magicLocator[:]...)
	b = le.AppendUint16(b, 1)
	b = le.AppendUint16(b, 0)
	b = le.AppendUint32(b, uint32(len(packs)))
	for _, p := range packs {
		b = append(b, p[:]...)
	}
	b = le.AppendUint32(b, uint32(len(l.Entries)))
	for _, e := range l.Entries {
		if !e.Known() {
			b = le.AppendUint32(b, locNone)
			b = le.AppendUint64(b, 0)
			b = le.AppendUint32(b, 0)
			continue
		}
		b = le.AppendUint32(b, pidx[e.Pack])
		b = le.AppendUint64(b, e.Off)
		b = le.AppendUint32(b, e.Stored)
	}
	return b
}

// DecodeLocator parses and validates a locator.
func DecodeLocator(raw []byte) (*Locator, error) {
	r := &reader{b: raw}
	if !bytes.Equal(r.take(4), magicLocator[:]) || r.u16() != 1 {
		return nil, errors.New("volimg: bad locator header")
	}
	r.u16() // flags
	np := r.u32()
	if np > SegmentBlocks || uint64(np)*32 > uint64(len(r.b)) {
		return nil, errors.New("volimg: bad locator pack count")
	}
	packs := make([]SHA, np)
	for i := range packs {
		copy(packs[i][:], r.take(32))
	}
	n := r.u32()
	if n > SegmentBlocks || uint64(n)*locEntryLen != uint64(len(r.b)) {
		return nil, errors.New("volimg: bad locator entry count")
	}
	l := &Locator{Entries: make([]LocEntry, n)}
	for i := range l.Entries {
		pi, off, stored := r.u32(), r.u64(), r.u32()
		if pi == locNone {
			continue
		}
		if pi >= np || stored == 0 || stored > maxObject {
			return nil, fmt.Errorf("volimg: locator entry %d out of range", i)
		}
		l.Entries[i] = LocEntry{Pack: packs[pi], Off: off, Stored: stored}
	}
	if r.err {
		return nil, errors.New("volimg: truncated locator")
	}
	return l, nil
}

// LocatorPacks returns the distinct packs an encoded (possibly enveloped)
// locator names.
func LocatorPacks(blob []byte) ([]SHA, error) {
	raw, err := Decode(blob)
	if err != nil {
		return nil, err
	}
	l, err := DecodeLocator(raw)
	if err != nil {
		return nil, err
	}
	seen := map[SHA]bool{}
	var out []SHA
	for _, e := range l.Entries {
		if e.Known() && !seen[e.Pack] {
			seen[e.Pack] = true
			out = append(out, e.Pack)
		}
	}
	return out, nil
}

// ---- reading packed blocks ----

// LocatorStore is what format 3 needs of a store beside ChunkStore.
type LocatorStore interface {
	// GetLocator returns the locator of segment seg; ErrNotFound when it
	// has none.
	GetLocator(ctx context.Context, org string, seg SHA) (*Locator, error)
	PutLocator(ctx context.Context, org string, seg SHA, l *Locator) error
	// ReadBlocks reads whole blocks placed by refs (LocEntry.Ref): ranged
	// GETs of their packs, neighbouring frames in one request. Each block
	// is verified; a pack that is gone is ErrNotFound and is never brought
	// back from the trash (a locator is a hint: the recipe path decides).
	ReadBlocks(ctx context.Context, org string, refs []ChunkRef) ([][]byte, error)
}

// Bounds of a packed read: frames of one pack closer than packedGap are read
// in one request, at most packedReadMax bytes.
const (
	packedGap     = 64 << 10
	packedReadMax = PackTargetWhole + (1 << 20)
)

// locatorNegTTL: how long a missing locator is remembered missing. A
// locator another host writes later (a segment of the same content committed
// in format 3 after this host found none) is found within this; meanwhile the
// segment's blocks read through their recipes. One 404 per segment per TTL
// on a host is cheap.
const locatorNegTTL = time.Minute

type locNeg struct {
	mu sync.Mutex
	m  map[string]time.Time
}

func (n *locNeg) has(k string) bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	t, ok := n.m[k]
	if ok && time.Since(t) > locatorNegTTL {
		delete(n.m, k)
		return false
	}
	return ok
}

func (n *locNeg) add(k string) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.m == nil || len(n.m) > 1<<16 {
		n.m = map[string]time.Time{}
	}
	n.m[k] = time.Now()
}

func (n *locNeg) drop(k string) {
	n.mu.Lock()
	delete(n.m, k)
	n.mu.Unlock()
}

// locatorMiss remembers missing locators. Found ones are not cached here:
// the reader (vold's packState) keeps the one bounded cache of them.
var locatorMiss locNeg

func (s *S3Store) GetLocator(ctx context.Context, org string, seg SHA) (*Locator, error) {
	k := org + "/" + seg.String()
	if locatorMiss.has(k) {
		return nil, ErrNotFound
	}
	blob, err := s.getUnverified(ctx, s.key(ObjectKey(org, KindLocs, seg.String())))
	if errors.Is(err, ErrNotFound) {
		locatorMiss.add(k)
		return nil, err
	}
	if err != nil {
		return nil, err
	}
	raw, err := Decode(blob)
	if err != nil {
		return nil, err
	}
	l, err := DecodeLocator(raw)
	if err != nil {
		return nil, fmt.Errorf("volimg: locator %s: %w", seg, err)
	}
	return l, nil
}

func (s *S3Store) PutLocator(ctx context.Context, org string, seg SHA, l *Locator) error {
	if err := s.put(ctx, s.key(ObjectKey(org, KindLocs, seg.String())), Encode(EncodeLocator(l))); err != nil {
		return err
	}
	locatorMiss.drop(org + "/" + seg.String())
	return nil
}

// planPacked groups whole-block refs into ranged reads, pack by pack.
func planPacked(refs []ChunkRef) []packRange {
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
			if last.pack == r.Pack && r.Off <= last.end+packedGap && max(end, last.end)-last.off <= packedReadMax {
				last.end = max(last.end, end)
				last.refs = append(last.refs, i)
				continue
			}
		}
		out = append(out, packRange{pack: r.Pack, off: r.Off, end: end, refs: []int{i}})
	}
	return out
}

func (s *S3Store) ReadBlocks(ctx context.Context, org string, refs []ChunkRef) ([][]byte, error) {
	for _, r := range refs {
		if err := r.validate(); err != nil {
			return nil, err
		}
	}
	out := make([][]byte, len(refs))
	ranges := planPacked(refs)
	g, gctx := newGroup(ctx, 8)
	for _, pr := range ranges {
		g.Go(func() error {
			m, err := s.readPackRangeOpt(gctx, org, pr, refs, false)
			if err != nil {
				return err
			}
			for _, i := range pr.refs {
				c, err := ChunkOf(refs[i], m[refs[i].frame()])
				if err != nil {
					return err
				}
				out[i] = c
			}
			return nil
		})
	}
	if err := g.Wait(); err != nil {
		return nil, err
	}
	return out, nil
}

// ---- MemStore ----

func (m *MemStore) GetLocator(_ context.Context, org string, seg SHA) (*Locator, error) {
	b, ok := m.get(ObjectKey(org, KindLocs, seg.String()))
	if !ok {
		return nil, ErrNotFound
	}
	raw, err := Decode(b)
	if err != nil {
		return nil, err
	}
	return DecodeLocator(raw)
}

func (m *MemStore) PutLocator(_ context.Context, org string, seg SHA, l *Locator) error {
	m.set(ObjectKey(org, KindLocs, seg.String()), Encode(EncodeLocator(l)))
	return nil
}

func (m *MemStore) ReadBlocks(_ context.Context, org string, refs []ChunkRef) ([][]byte, error) {
	out := make([][]byte, len(refs))
	for i, r := range refs {
		body, ok := m.get(ObjectKey(org, KindPacks, r.Pack.String()))
		if !ok {
			return nil, ErrNotFound
		}
		if r.Off+uint64(r.Stored) > uint64(len(body)) {
			return nil, fmt.Errorf("volimg: frame past pack %s", r.Pack)
		}
		frame, err := DecodeFrame(r, body[r.Off:r.Off+uint64(r.Stored)])
		if err != nil {
			return nil, err
		}
		if out[i], err = ChunkOf(r, frame); err != nil {
			return nil, err
		}
	}
	return out, nil
}
