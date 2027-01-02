package vold

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"unsafe"

	"golang.org/x/sys/unix"
)

// ImageMap is a loaded image: the sha of each 1 MiB block (zero = hole) plus
// the descriptor fields that carry forward into the next commit.
//
// The shas are held in leaves of mapLeafBlocks blocks, and a leaf that is all
// holes is not held at all, so a map costs what the image holds, not what it
// could: an empty 40 TiB ext4 image is ~5 GiB of metadata blocks in ~21k
// leaves (170 MiB), where one sha per block would be 1.25 GiB. Leaves are
// shared copy-on-write between a map and its clones. The leaf table is paged
// too (leafTable: a page of 4096 leaf pointers, 1 TiB of image, not held
// while all its leaves are holes), so Clone copies one pointer per TiB, the
// first Set into a shared page copies that page (32 KiB) and into a shared
// leaf that leaf (8 KiB): a commit's map costs what the commit changed. Whole,
// the table was 8 bytes a leaf, 312 MiB at 10,000 TiB, copied by every
// commit. A map only changes pages and leaves it owns (owner == its id);
// Clone takes ownership away from both maps, so neither can change a page or
// a leaf the other reads.
type ImageMap struct {
	SizeBytes int64
	FS        ImageFS
	nb        int64
	leaves    leafTable
	nonZero   int64
	id        atomic.Uint64
	segShas   []*string // the segment shas the blocks came from
	// setMu: Set is called from a commit's parallel workers, one block
	// each. Two of them in one shared leaf both copied it and the last
	// pointer stored won: the other block's sha was lost (and the counts
	// raced). Readers do not take it: no block is read while it is set.
	setMu sync.Mutex
	// hint: the recipe bundle hint generation (+1) the store last had this
	// map's blocks named under (Daemon.hintBase); 0 is never.
	hint atomic.Uint64
	// lz: the segments not loaded yet (lazymap.go); nil when none ever was.
	lz *lazySegs
}

// mapLeafBlocks is how many blocks one leaf maps: 8 KiB of shas, 256 MiB of image.
const mapLeafBlocks = 256

type mapLeaf struct {
	s     [mapLeafBlocks]Sha
	nz    int32  // non-zero entries
	owner uint64 // the id of the map that may change it in place
}

var mapIDs atomic.Uint64

// leafPageLeaves: the leaves of one page of the leaf table (32 KiB of
// pointers, 1 TiB of image).
const leafPageLeaves = 4096

type leafPage struct {
	l     [leafPageLeaves]*mapLeaf
	owner uint64 // the id of the map that may change it in place
}

// leafTable is a map's leaves by index, in pages made on the first leaf put
// into one. Pages are shared copy-on-write like the leaves.
type leafTable struct {
	pages []*leafPage
	n     int64 // leaves
}

func newLeafTable(n int64) leafTable {
	return leafTable{pages: make([]*leafPage, (n+leafPageLeaves-1)/leafPageLeaves), n: n}
}

// len is the number of leaves the table maps (held or not).
func (t *leafTable) len() int64 { return t.n }

// The page pointers and a page's leaf pointers are loaded and stored
// atomically: a lazy map installs a segment's leaves (under setMu) while
// guest reads look up the leaves of segments already loaded in the same
// page, and a page is replaced by its copy the first time the map puts a
// leaf into one it does not own. A reader sees the old page or the copy,
// which hold the same leaves for every segment it may read.
func loadPage(pp **leafPage) *leafPage {
	return (*leafPage)(atomic.LoadPointer((*unsafe.Pointer)(unsafe.Pointer(pp))))
}

func storePage(pp **leafPage, p *leafPage) {
	atomic.StorePointer((*unsafe.Pointer)(unsafe.Pointer(pp)), unsafe.Pointer(p))
}

func loadLeaf(pl **mapLeaf) *mapLeaf {
	return (*mapLeaf)(atomic.LoadPointer((*unsafe.Pointer)(unsafe.Pointer(pl))))
}

func storeLeaf(pl **mapLeaf, l *mapLeaf) {
	atomic.StorePointer((*unsafe.Pointer)(unsafe.Pointer(pl)), unsafe.Pointer(l))
}

// get is leaf li (nil: all holes).
func (t *leafTable) get(li int64) *mapLeaf {
	if p := loadPage(&t.pages[li/leafPageLeaves]); p != nil {
		return loadLeaf(&p.l[li%leafPageLeaves])
	}
	return nil
}

// page is page pi (nil: all holes).
func (t *leafTable) page(pi int64) *leafPage {
	if pi < int64(len(t.pages)) {
		return loadPage(&t.pages[pi])
	}
	return nil
}

// put makes l leaf li, for the map whose id is id: a page that map does not
// own is copied first. Puts into one map are serialized (setMu).
func (t *leafTable) put(li int64, l *mapLeaf, id uint64) {
	pi := li / leafPageLeaves
	p := loadPage(&t.pages[pi])
	switch {
	case p == nil:
		if l == nil {
			return
		}
		p = &leafPage{owner: id}
		storeLeaf(&p.l[li%leafPageLeaves], l)
		storePage(&t.pages[pi], p)
		return
	case loadLeaf(&p.l[li%leafPageLeaves]) == l:
		return
	case p.owner != id:
		cp := &leafPage{owner: id}
		for k := range p.l {
			cp.l[k] = loadLeaf(&p.l[k])
		}
		cp.l[li%leafPageLeaves] = l
		storePage(&t.pages[pi], cp)
		return
	}
	storeLeaf(&p.l[li%leafPageLeaves], l)
}

// clone copies the page table, never a page.
func (t *leafTable) clone() leafTable {
	pages := make([]*leafPage, len(t.pages))
	for i := range t.pages {
		pages[i] = loadPage(&t.pages[i])
	}
	return leafTable{pages: pages, n: t.n}
}

// grow extends the table to n leaves, all holes.
func (t *leafTable) grow(n int64) {
	if n <= t.n {
		return
	}
	t.n = n
	for int64(len(t.pages))*leafPageLeaves < n {
		t.pages = append(t.pages, nil)
	}
}

// each calls fn for every held leaf, in order, until fn returns false.
func (t *leafTable) each(fn func(li int64, l *mapLeaf) bool) {
	for pi := range t.pages {
		p := loadPage(&t.pages[pi])
		if p == nil {
			continue
		}
		for k := range p.l {
			if l := loadLeaf(&p.l[k]); l != nil && !fn(int64(pi)*leafPageLeaves+int64(k), l) {
				return
			}
		}
	}
}

func newImageMap(size int64, fs ImageFS) *ImageMap {
	nb := (size + BlockSize - 1) / BlockSize
	m := &ImageMap{SizeBytes: nb * BlockSize, FS: fs, nb: nb, leaves: newLeafTable((nb + mapLeafBlocks - 1) / mapLeafBlocks),
		segShas: make([]*string, (nb+SegmentBlocks-1)/SegmentBlocks)}
	m.id.Store(mapIDs.Add(1))
	return m
}

// mapOfBlocks builds a map from one sha per block (tests, tools).
func mapOfBlocks(blocks []Sha) *ImageMap {
	m := newImageMap(int64(len(blocks))*BlockSize, ImageFS{Type: "ext4", BlockSize: 4096})
	for i, s := range blocks {
		if !s.IsZero() {
			m.Set(int64(i), s)
		}
	}
	return m
}

// NBlocks is the number of 1 MiB blocks.
func (m *ImageMap) NBlocks() int64 { return m.nb }

// NonZero is the number of blocks that are not holes.
func (m *ImageMap) NonZero() int64 { return m.nonZero }

// At is block i's sha (zero: a hole, or past the end).
func (m *ImageMap) At(i int64) Sha {
	if i < 0 || i >= m.nb {
		return Sha{}
	}
	if m.lz != nil && !m.loaded(i) {
		m.mustLoad(int(i / SegmentBlocks))
	}
	if l := m.leaves.get(i / mapLeafBlocks); l != nil {
		return l.s[i%mapLeafBlocks]
	}
	return Sha{}
}

// Set makes block i's sha s. i must be in the image. Safe from several
// goroutines at once (each its own blocks).
func (m *ImageMap) Set(i int64, s Sha) {
	if i < 0 || i >= m.nb {
		panic(fmt.Sprintf("image map: block %d of %d", i, m.nb))
	}
	if m.lz != nil && !m.loaded(i) {
		m.mustLoad(int(i / SegmentBlocks))
	}
	m.setMu.Lock()
	defer m.setMu.Unlock()
	li, j := i/mapLeafBlocks, i%mapLeafBlocks
	l := m.leaves.get(li)
	id := m.id.Load()
	switch {
	case l == nil:
		if s.IsZero() {
			return
		}
		l = &mapLeaf{owner: id}
		m.leaves.put(li, l, id)
	case l.owner != id:
		if l.s[j] == s {
			return
		}
		cp := *l
		cp.owner = id
		l = &cp
		m.leaves.put(li, l, id)
	}
	old := l.s[j]
	switch {
	case old.IsZero() && !s.IsZero():
		l.nz++
		m.nonZero++
	case !old.IsZero() && s.IsZero():
		l.nz--
		m.nonZero--
	}
	l.s[j] = s
	if l.nz == 0 {
		m.leaves.put(li, nil, id)
	}
}

// nextHeld is the first block at or after i in a leaf the map holds (one
// that may not be a hole), or NBlocks: the holes between cost a look at each
// page of the leaf table, not at each block. For a map loaded whole.
func (m *ImageMap) nextHeld(i int64) int64 {
	for li := max(i, 0) / mapLeafBlocks; li < m.leaves.len(); {
		if m.leaves.page(li/leafPageLeaves) == nil {
			li = (li/leafPageLeaves + 1) * leafPageLeaves
			continue
		}
		if m.leaves.get(li) != nil {
			return max(i, li*mapLeafBlocks)
		}
		li++
	}
	return m.nb
}

// Range returns the shas of blocks [lo, hi) (a copy).
func (m *ImageMap) Range(lo, hi int64) []Sha {
	lo, hi = max(lo, 0), min(hi, m.nb)
	if hi <= lo {
		return nil
	}
	if m.lz != nil {
		for s := int(lo / SegmentBlocks); int64(s)*SegmentBlocks < hi; s++ {
			m.mustLoad(s)
		}
	}
	out := make([]Sha, hi-lo)
	for li := lo / mapLeafBlocks; li*mapLeafBlocks < hi; li++ {
		l := m.leaves.get(li)
		if l == nil {
			continue
		}
		a, b := max(lo, li*mapLeafBlocks), min(hi, (li+1)*mapLeafBlocks)
		copy(out[a-lo:b-lo], l.s[a-li*mapLeafBlocks:b-li*mapLeafBlocks])
	}
	return out
}

// Each calls fn for every block that is not a hole, in block order, until fn
// returns false. It costs the leaves the image holds, not its size.
func (m *ImageMap) Each(fn func(blk int64, s Sha) bool) {
	m.mustLoadAll()
	m.leaves.each(func(li int64, l *mapLeaf) bool {
		base := li * mapLeafBlocks
		for j := range l.s {
			if !l.s[j].IsZero() && !fn(base+int64(j), l.s[j]) {
				return false
			}
		}
		return true
	})
}

// EachChanged calls fn for every block whose sha differs between m and o (o
// may be nil: every block of m), visiting only the leaves that are not shared
// between them, so a commit's diff against its base costs what it changed.
func (m *ImageMap) EachChanged(o *ImageMap, fn func(blk int64, now, was Sha)) {
	n := m.leaves.len()
	if o != nil {
		n = max(n, o.leaves.len())
	}
	const perSeg = SegmentBlocks / mapLeafBlocks
	for li := int64(0); li < n; li++ {
		if li%leafPageLeaves == 0 && o != nil {
			// A page both maps share is the same in both, and so is every
			// segment in it that is pending in both under the same sha or in
			// neither.
			pi := li / leafPageLeaves
			if m.leaves.page(pi) == o.leaves.page(pi) && m.samePending(o, int(li/perSeg), int((min(n, li+leafPageLeaves)+perSeg-1)/perSeg)) {
				li += leafPageLeaves - 1
				continue
			}
		}
		if li%perSeg == 0 {
			// A segment neither map loaded yet, of the same sha, is the same
			// in both; one that either has still to load is loaded first.
			s := int(li / perSeg)
			p, q := m.pendingSeg(s), o.pendingSegOrNil(s)
			if p != nil && q != nil && *p == *q {
				li += perSeg - 1
				continue
			}
			if p != nil {
				m.mustLoad(s)
			}
			if q != nil {
				o.mustLoad(s)
			}
		}
		var a, b *mapLeaf
		if li < m.leaves.len() {
			a = m.leaves.get(li)
		}
		if o != nil && li < o.leaves.len() {
			b = o.leaves.get(li)
		}
		if a == b {
			continue
		}
		base := li * mapLeafBlocks
		for j := 0; j < mapLeafBlocks; j++ {
			var x, y Sha
			if a != nil {
				x = a.s[j]
			}
			if b != nil {
				y = b.s[j]
			}
			if x != y {
				fn(base+int64(j), x, y)
			}
		}
	}
}

// Clone copies the map (copy-on-write base for a commit): the leaf table,
// never the leaves.
func (m *ImageMap) Clone() *ImageMap {
	// Under setMu: a segment loaded in the background goes in whole, into
	// both the leaves and the pending table this copies.
	m.setMu.Lock()
	defer m.setMu.Unlock()
	c := &ImageMap{SizeBytes: m.SizeBytes, FS: m.FS, nb: m.nb, leaves: m.leaves.clone(),
		nonZero: m.nonZero, segShas: append([]*string(nil), m.segShas...), lz: m.cloneLazy()}
	c.id.Store(mapIDs.Add(1))
	// The source gives up its leaves too: a later Set on it copies first.
	m.id.Store(mapIDs.Add(1))
	return c
}

// growTo extends the map to size bytes (rounded up to whole blocks) with
// holes, and reports whether it grew. Only the last segment of the old size
// can change (when the old size ended inside it): its sha is forgotten so
// the next Describe encodes it again at its new length. Never shrinks.
func (m *ImageMap) growTo(size int64) bool {
	nb := (size + BlockSize - 1) / BlockSize
	old := m.nb
	if nb <= old {
		return false
	}
	if old%SegmentBlocks != 0 {
		// Its last segment is encoded again at its new length: it must be
		// loaded (growTo's callers Ready it first).
		m.mustLoad(int(old / SegmentBlocks))
	}
	m.nb = nb
	m.SizeBytes = nb * BlockSize
	m.leaves.grow((nb + mapLeafBlocks - 1) / mapLeafBlocks)
	nseg := int((nb + SegmentBlocks - 1) / SegmentBlocks)
	if old%SegmentBlocks != 0 {
		if last := int(old / SegmentBlocks); last < len(m.segShas) {
			m.segShas[last] = nil
		}
	}
	for len(m.segShas) < nseg {
		m.segShas = append(m.segShas, nil)
	}
	m.growLazy(nseg)
	return true
}

// EmptyImage is an all-hole image of size bytes.
func EmptyImage(size int64) *ImageMap {
	return newImageMap(size, ImageFS{Type: "ext4", BlockSize: 4096})
}

// segNonZero is the number of non-hole blocks in segment s.
func (m *ImageMap) segNonZero(s int) int64 {
	var n int64
	for li := int64(s) * (SegmentBlocks / mapLeafBlocks); li < min(int64(s+1)*(SegmentBlocks/mapLeafBlocks), m.leaves.len()); li++ {
		if l := m.leaves.get(li); l != nil {
			n += int64(l.nz)
		}
	}
	return n
}

// setRange stores shas as blocks lo... (a map segment read from the store).
func (m *ImageMap) setRange(lo int64, shas []Sha) {
	for i, s := range shas {
		if !s.IsZero() || !m.At(lo+int64(i)).IsZero() {
			m.Set(lo+int64(i), s)
		}
	}
}

// Describe rebuilds the descriptor for m, re-encoding only the segments in
// dirtySegs (and any whose sha is not known locally). It returns the segment
// bodies to upload keyed by segment index. It costs the leaf table and the
// segments it encodes, not the image size.
func (m *ImageMap) Describe(dirtySegs map[int]bool) (*ImageDesc, map[int][]byte) {
	nb := m.nb
	nseg := int((nb + SegmentBlocks - 1) / SegmentBlocks)
	d := &ImageDesc{V: 1, BlockSize: BlockSize, SizeBytes: m.SizeBytes, SegmentBlocks: SegmentBlocks, Segments: make([]*string, nseg), FS: m.FS, NonZeroBlocks: m.nonZero}
	if d.FS.Type == "" {
		d.FS = ImageFS{Type: "ext4", BlockSize: 4096}
	}
	bodies := map[int][]byte{}
	for s := 0; s < nseg; s++ {
		if m.pendingSeg(s) != nil {
			// Not loaded: unchanged since its image, whose sha it keeps.
			if !dirtySegs[s] && s < len(m.segShas) && m.segShas[s] != nil {
				d.Segments[s] = m.segShas[s]
				continue
			}
			m.mustLoad(s)
		}
		nonZero := m.segNonZero(s) > 0
		if !dirtySegs[s] && s < len(m.segShas) && (m.segShas[s] != nil || !nonZero) {
			d.Segments[s] = m.segShas[s]
			continue
		}
		if !nonZero {
			d.Segments[s] = nil
			continue
		}
		lo := int64(s) * SegmentBlocks
		body := EncodeSegment(m.Range(lo, min(lo+SegmentBlocks, nb)))
		h := sum(body).String()
		d.Segments[s] = &h
		bodies[s] = body
	}
	return d, bodies
}

// adoptSegments records the segment shas a descriptor names, so the next
// Describe can reuse the untouched ones.
func (m *ImageMap) adoptSegments(d *ImageDesc) {
	m.segShas = append(m.segShas[:0], d.Segments...)
}

// ---- base.bin ----
//
// base.bin is the local copy of a mount's base map: the image size (u64)
// then one raw sha per block. Its holes are left holes in the file (a sparse
// file reads them as zeros, which is what a hole is), so writing and reading
// it costs the blocks the image holds. A commit's write rewrites only the
// leaves it changed, in place (writeBaseDelta); base.tag says which image it
// holds, and says none while a write is under way.

// marshal renders base.bin whole (tests).
func (m *ImageMap) marshal() []byte {
	b := make([]byte, 8+32*m.nb)
	binary.LittleEndian.PutUint64(b, uint64(m.SizeBytes))
	m.Each(func(i int64, s Sha) bool {
		copy(b[8+32*i:], s[:])
		return true
	})
	return b
}

func unmarshalImageMap(b []byte, d *ImageDesc) (*ImageMap, error) {
	if len(b) < 8 {
		return nil, errors.New("base.bin: short")
	}
	size := int64(binary.LittleEndian.Uint64(b))
	nb := size / BlockSize
	if size <= 0 || size%BlockSize != 0 || int64(len(b)) != 8+32*nb {
		return nil, fmt.Errorf("base.bin: size %d len %d", size, len(b))
	}
	m := newImageMap(size, ImageFS{})
	var s Sha
	for i := int64(0); i < nb; i++ {
		copy(s[:], b[8+32*i:])
		if !s.IsZero() {
			m.Set(i, s)
		}
	}
	finishBase(m, d, size)
	return m, nil
}

func finishBase(m *ImageMap, d *ImageDesc, size int64) {
	if d != nil {
		m.FS = d.FS
	}
	// The descriptor's segment shas describe this map only at its size: a
	// root disk's base.bin is grown past the image it was opened from
	// (Daemon.create), and reusing that image's last, shorter segment would
	// name the wrong blocks.
	if d != nil && d.SizeBytes == size {
		m.adoptSegments(d)
	}
}

// seekFile is a variable for tests.
var seekFile = unix.Seek

// readBaseFile reads base.bin, only the parts of the file that hold data.
func readBaseFile(p string, d *ImageDesc) (*ImageMap, error) {
	f, err := os.Open(p)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return nil, err
	}
	var hdr [8]byte
	if _, err := f.ReadAt(hdr[:], 0); err != nil {
		return nil, errors.New("base.bin: short")
	}
	size := int64(binary.LittleEndian.Uint64(hdr[:]))
	nb := size / BlockSize
	if size <= 0 || size%BlockSize != 0 || st.Size() != 8+32*nb {
		return nil, fmt.Errorf("base.bin: size %d len %d", size, st.Size())
	}
	m := newImageMap(size, ImageFS{})
	buf := make([]byte, 32*mapLeafBlocks*16)
	var s Sha
	for off := int64(8); off < st.Size(); {
		data, err := seekFile(int(f.Fd()), off, unix.SEEK_DATA)
		if errors.Is(err, unix.ENXIO) {
			break // only holes past off
		}
		if err != nil {
			return nil, fmt.Errorf("base.bin: %w", err) // no map: blocks left out would read as zeros
		}
		hole, err := unix.Seek(int(f.Fd()), data, unix.SEEK_HOLE)
		if err != nil {
			hole = st.Size()
		}
		// Whole shas only: a region may start or end inside one.
		from := 8 + (max(data, 8)-8)/32*32
		to := min(st.Size(), 8+(hole-8+31)/32*32)
		for at := from; at < to; at += int64(len(buf)) {
			n := min(int64(len(buf)), to-at)
			if _, err := f.ReadAt(buf[:n], at); err != nil && !errors.Is(err, io.EOF) {
				return nil, err
			}
			for k := int64(0); k+32 <= n; k += 32 {
				copy(s[:], buf[k:])
				if !s.IsZero() {
					m.Set((at-8+k)/32, s)
				}
			}
		}
		off = to
	}
	finishBase(m, d, size)
	return m, nil
}

// writeBaseFile writes base.bin whole, as a new sparse file renamed over the
// old one: the leaves the map holds, holes for the rest.
func writeBaseFile(p string, m *ImageMap, synced bool) error {
	tmp := fmt.Sprintf("%s.%d.tmp", p, mapIDs.Add(1))
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	fail := func(err error) error {
		f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Truncate(8 + 32*m.nb); err != nil {
		return fail(err)
	}
	var hdr [8]byte
	binary.LittleEndian.PutUint64(hdr[:], uint64(m.SizeBytes))
	if _, err := f.WriteAt(hdr[:], 0); err != nil {
		return fail(err)
	}
	if err := writeLeaves(f, m, nil); err != nil {
		return fail(err)
	}
	if synced {
		if err := f.Sync(); err != nil {
			return fail(err)
		}
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, p); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if synced {
		if d, err := os.Open(filepath.Dir(p)); err == nil {
			_ = d.Sync()
			d.Close()
		}
	}
	return nil
}

// writeLeaves writes the leaves of m that are not shared with was (all of
// them when was is nil) at their place in base.bin; a leaf m no longer
// holds is punched out.
func writeLeaves(f *os.File, m, was *ImageMap) error {
	if !m.Complete() {
		return errBasePartial
	}
	buf := make([]byte, 32*mapLeafBlocks)
	for li := int64(0); li < m.leaves.len(); li++ {
		if li%leafPageLeaves == 0 {
			// A page neither map holds is holes in both (a new file is holes
			// already); one both share is the same in both.
			p := m.leaves.page(li / leafPageLeaves)
			if (p == nil && was == nil) || (was != nil && p == was.leaves.page(li/leafPageLeaves)) {
				li += leafPageLeaves - 1
				continue
			}
		}
		l := m.leaves.get(li)
		var w *mapLeaf
		if was != nil && li < was.leaves.len() {
			w = was.leaves.get(li)
		}
		if was != nil && l == w {
			continue
		}
		at := 8 + li*mapLeafBlocks*32
		n := min(int64(mapLeafBlocks), m.nb-li*mapLeafBlocks) * 32
		if l == nil {
			if was == nil {
				continue // a new file is holes already
			}
			if err := unix.Fallocate(int(f.Fd()), unix.FALLOC_FL_PUNCH_HOLE|unix.FALLOC_FL_KEEP_SIZE, at, n); err != nil {
				clear(buf[:n])
				if _, err := f.WriteAt(buf[:n], at); err != nil {
					return err
				}
			}
			continue
		}
		for j := int64(0); j < n/32; j++ {
			copy(buf[32*j:], l.s[j][:])
		}
		if _, err := f.WriteAt(buf[:n], at); err != nil {
			return err
		}
	}
	return nil
}

// writeBaseDelta brings base.bin from was (the map it holds, of the same
// size) to m in place, rewriting only the leaves the two do not share. The
// tag is cleared first, so a write cut short leaves a base.bin that names no
// image and is rebuilt from the state's (loadBase).
func writeBaseDelta(dir string, m, was *ImageMap, imageSha string) error {
	p := filepath.Join(dir, "base.bin")
	if was == nil || was.nb != m.nb || was.SizeBytes != m.SizeBytes || imageSha == "" || !m.Complete() {
		return writeBase(dir, m, imageSha, false)
	}
	if err := writeFileDurable(filepath.Join(dir, "base.tag"), []byte("writing")); err != nil {
		return err
	}
	f, err := os.OpenFile(p, os.O_WRONLY, 0)
	if err != nil {
		return writeBase(dir, m, imageSha, false)
	}
	// No sync, as writeFileDurable: what base.bin has to survive is a
	// daemon crash, and every write above is in the kernel before the tag.
	if err := writeLeaves(f, m, was); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return writeFileDurable(filepath.Join(dir, "base.tag"), []byte(imageSha))
}

// pendingSegOrNil is pendingSeg for a map that may be nil.
func (m *ImageMap) pendingSegOrNil(s int) *string {
	if m == nil {
		return nil
	}
	return m.pendingSeg(s)
}

// errBasePartial: base.bin is not written from a map that is not loaded
// whole; its tag says so instead (writeBase).
var errBasePartial = errors.New("base map not loaded whole")

// heldBytes is what the map holds in memory: its leaf table and its leaves.
func (m *ImageMap) heldBytes() int64 {
	n := int64(len(m.leaves.pages)) * 8
	for pi := range m.leaves.pages {
		if p := loadPage(&m.leaves.pages[pi]); p != nil {
			n += int64(unsafe.Sizeof(*p))
		}
	}
	m.leaves.each(func(_ int64, l *mapLeaf) bool {
		n += int64(unsafe.Sizeof(*l))
		return true
	})
	return n
}
