//go:build linux

package vold

import (
	"encoding/binary"
	"errors"
	"fmt"
	"math/bits"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
)

// Unit states within one epoch.
const (
	unitNone    = 0
	unitWritten = 1 // the epoch's overlay file holds the unit's bytes
	unitZero    = 2 // the unit reads as zeros (discarded or write-zeroes)
)

// bitmapMagic marks the dense layout; bitmapMagicLeaves the leaf layout.
// Both are opened, whichever a file has. These are host-local epoch files,
// not part of the volume format.
var (
	bitmapMagic       = [4]byte{'P', 'T', 'V', 'B'}
	bitmapMagicLeaves = [4]byte{'P', 'T', 'V', 'L'}
)

const bitmapHeader = 4096

// A leaf holds the written and zero bits of leafBlocks blocks in one 4 KiB
// page of the file. Only the leaves of blocks the epoch touched are
// allocated, so an epoch costs what it wrote, not what the image could hold.
const (
	leafBlocks = 64
	leafUnits  = leafBlocks * unitsPerBlock
	leafWords  = leafUnits / 64 // per bitset
	leafBytes  = 2 * leafWords * 8
	dirFanout  = 512 // leaves per second-level directory page in memory
)

// epochBitmap is an epoch's dirty set at 4 KiB granularity, kept in a
// MAP_SHARED mapping of a file so it survives the death of the process (the
// page cache keeps it) and is persisted with msync at the epoch switch.
//
// No store ever lands in a hole of the mapping. A store into a mapped hole
// makes the filesystem allocate a block in the page fault, and on a full
// disk that fault is a SIGBUS: it killed vold, every mount on the host with
// it, and the dirty bitmap pages that could not be written back took their
// written bits along, so writes the guest had already fsynced read back as
// zeros after the restart.
//
// Leaf layout (new epochs once createLeaves is on, and always for an image
// whose dense bitmap would pass denseMaxBytes): 4 KiB header, a directory with one bit per leaf
// (allocated up front, a few KiB), then one 4 KiB page per leaf of 64 blocks
// at a fixed offset, written bitset then zero bitset. A leaf's page is
// allocated (fallocate) the first time a unit in it is set, before the bit
// is stored and so before the write is acknowledged; a full disk fails that
// write with ENOSPC instead of faulting. Its directory bit is set after the
// allocation and before any of its unit bits, so a reopen finds every leaf
// that can hold a set bit by reading the directory alone.
//
// Dense layout (what every vold before the leaf layout wrote, and still
// what new epochs get while createLeaves is off): 4 KiB header, one summary byte per 1 MiB block, then the written and
// zero bitsets, the whole file allocated at open. Its leaves point into the
// dense bitsets.
type epochBitmap struct {
	f       *os.File
	mem     []byte
	nBlocks int64
	nUnits  int64
	dense   bool
	summary []byte   // dense layout only: kept for an older vold reopening it
	dir     []uint64 // leaf layout: one bit per allocated leaf
	leafOff int64
	// zw is how many words past a leaf's first written word its first zero
	// word is (the leaf's own page, or the dense zero bitset).
	zw  int64
	top []atomic.Pointer[leafDir]
	mu  sync.Mutex // creates directory pages and allocates leaf pages
	// setUnits counts units with any state, for dirty-byte reporting.
	setUnits atomic.Int64
	// wb: the write-behind is on, so blocks keep write sequences (bump).
	wb bool
	// addr and size are where mem was mapped, kept after close: a memory
	// fault is matched against them (Mount.notePanic).
	addr, size uintptr
}

// leafDir is the in-memory directory of dirFanout leaves. touched and seq
// are memory only: touched is rebuilt from the bits at open (a journal
// replay's touch is redone by the commit that replays it), and a restart
// forgets every write-behind record with the sequences.
type leafDir struct {
	// bits: each leaf's first written word in the mapping, nil until its
	// page is allocated.
	bits    [dirFanout]atomic.Pointer[uint64]
	touched [dirFanout]atomic.Uint64 // one bit per block with any unit set
	seq     [dirFanout]atomic.Pointer[[leafBlocks]atomic.Uint64]
}

// createLeaves: new epoch bitmaps get the leaf layout. Off while some host
// may still run a vold that opens only the dense layout: every daemon must
// read both before any writes the leaf layout, so a rollback never meets a
// file it can not open.
const createLeaves = false

// denseMaxBytes is the largest dense bitmap a new epoch gets: the one of the
// 1024 GiB size class, the largest without an org override. The dense layout
// costs 65 bytes of host disk per MiB of image whatever is written (65 MiB
// at 1 TiB, 650 GiB for a 10 PiB class volume, all allocated at open), so a
// larger image gets the leaf layout even while createLeaves is off. Only an
// override's class is past it, and a vold that predates the leaf layout
// could not serve one anyway: its open allocated the whole dense file, and
// on a 10 PiB class that filled the host disk.
var denseMaxBytes = func() int64 { _, _, _, t := bitmapLayout(int64(1<<40) / BlockSize); return t }()

// ErrHostDiskFull: an epoch file was refused because allocating it would take
// the host's data disk past its reserve. Nothing was allocated; the try that
// met it backs off and the mount reports itself degraded (HostDiskFullCode).
var ErrHostDiskFull = errors.New("host disk full")

// HostDiskFullCode classifies a mount whose epoch files the host disk can not
// hold: its writes since the last commit stay in the open epoch, which no
// commit can freeze until space is freed.
const HostDiskFullCode = "host_disk_full"

// hostDiskFull reports an error from ErrHostDiskFull (or its text, from a try
// whose error crossed a string).
func hostDiskFull(err error) bool {
	return err != nil && (errors.Is(err, ErrHostDiskFull) || strings.Contains(err.Error(), ErrHostDiskFull.Error()))
}

// diskReserve is what an epoch file allocation always leaves free on the
// host's data disk: a twentieth of it, the reserve the write-behind keeps
// (Daemon.diskFree).
func diskReserve(total int64) int64 { return total / 20 }

// statEpochDisk is the size of the filesystem an epoch file is allocated in
// and the space left on it: the data disk's figures (statDataDisk). A var of
// its own so a test can fill the epochs' disk alone.
var statEpochDisk = func(dir string) (total, avail int64, err error) { return statDataDisk(dir) }

// checkSpace refuses an allocation of need bytes in dir's filesystem that
// would leave less than diskReserve free.
func checkSpace(dir string, need int64) error {
	if need <= 0 {
		return nil
	}
	total, avail, err := statEpochDisk(dir)
	if err != nil {
		return nil // no figure: the allocation itself still fails cleanly
	}
	if res := diskReserve(total); avail-need < res {
		return fmt.Errorf("%w: allocating %d KiB would leave %d MiB of %d MiB free, under the %d MiB reserve",
			ErrHostDiskFull, need>>10, max(avail-need, 0)>>20, total>>20, res>>20)
	}
	return nil
}

// leafPageOK: the leaf layout allocates its leaves 4 KiB at a time, so it
// is only used where a page is 4 KiB; elsewhere every epoch stays dense.
var leafPageOK = os.Getpagesize() == leafBytes

// wbAlloc allocates the write sequences (the write-behind is on).
var wbAlloc = writeBehindOn()

func align4k(n int64) int64 { return (n + 4095) &^ 4095 }

// bitmapLayout is the dense layout an older vold wrote.
func bitmapLayout(nBlocks int64) (summaryOff, writtenOff, zeroOff, total int64) {
	nUnits := nBlocks * unitsPerBlock
	words := (nUnits + 63) / 64
	summaryOff = bitmapHeader
	writtenOff = align4k(summaryOff + nBlocks)
	zeroOff = align4k(writtenOff + words*8)
	total = align4k(zeroOff + words*8)
	return
}

// leafLayout is the leaf layout. Only [0, leafOff) is allocated at open.
func leafLayout(nBlocks int64) (nLeaves, leafOff, total int64) {
	nLeaves = (nBlocks + leafBlocks - 1) / leafBlocks
	leafOff = align4k(bitmapHeader + (nLeaves+63)/64*8)
	total = leafOff + nLeaves*leafBytes
	return
}

// openBitmap opens or creates the bitmap file for an image of nBlocks. An
// existing file keeps the layout it has; a new one gets the leaf layout when
// createLeaves is on and the host's pages are 4 KiB, else the dense one.
func openBitmap(path string, nBlocks int64) (*epochBitmap, error) {
	return openBitmapAs(path, nBlocks, createLeaves && leafPageOK)
}

// openBitmapAs is openBitmap creating a new file in the leaf layout when
// leaves is set, else in the dense one.
func openBitmapAs(path string, nBlocks int64, leaves bool) (*epochBitmap, error) {
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return nil, err
	}
	b, err := openBitmapFile(path, f, nBlocks, leaves)
	if err != nil {
		f.Close()
		return nil, err
	}
	return b, nil
}

func openBitmapFile(path string, f *os.File, nBlocks int64, leaves bool) (b *epochBitmap, err error) {
	st, err := f.Stat()
	if err != nil {
		return nil, err
	}
	fresh := st.Size() == 0
	if !fresh {
		var magic [4]byte
		if _, err := f.ReadAt(magic[:], 0); err != nil {
			return nil, fmt.Errorf("bitmap %s: read header: %w", path, err)
		}
		if magic == [4]byte{} {
			// An open that failed before it wrote the header (its allocation
			// did not fit): no bit was ever stored in it, since the header
			// goes in before the mapping is used. Started over, so a failed
			// open is not a file that refuses every later one ("bad header")
			// while it keeps whatever its allocation got.
			if err := f.Truncate(0); err != nil {
				return nil, err
			}
			if st, err = f.Stat(); err != nil {
				return nil, err
			}
			fresh = true
		}
	}
	if fresh {
		defer func() {
			if err != nil {
				// Nothing of a refused new file stays on the disk.
				_ = f.Truncate(0)
				_ = os.Remove(path)
			}
		}()
	}
	_, _, _, denseTotal := bitmapLayout(nBlocks)
	leaves = leaves || denseTotal > denseMaxBytes
	dense := fresh && !(leaves && leafPageOK)
	if dense && denseTotal > denseMaxBytes {
		return nil, fmt.Errorf("bitmap %s: a %d GiB image needs the leaf layout (its dense bitmap would take %d MiB of host disk), which needs 4 KiB pages, and this host has %d: the size class is refused on this host",
			path, nBlocks>>10, denseTotal>>20, os.Getpagesize())
	}
	if !fresh {
		var hdr [16]byte
		if _, err := f.ReadAt(hdr[:], 0); err != nil {
			return nil, fmt.Errorf("bitmap %s: read header: %w", path, err)
		}
		switch [4]byte(hdr[0:4]) {
		case bitmapMagic:
			dense = true
		case bitmapMagicLeaves:
			if !leafPageOK {
				return nil, fmt.Errorf("bitmap %s: leaf layout needs 4 KiB pages, this host has %d", path, os.Getpagesize())
			}
		default:
			return nil, fmt.Errorf("bitmap %s: bad header", path)
		}
		if int64(binary.LittleEndian.Uint64(hdr[8:])) != nBlocks {
			return nil, fmt.Errorf("bitmap %s: bad header", path)
		}
	}
	b = &epochBitmap{f: f, nBlocks: nBlocks, nUnits: nBlocks * unitsPerBlock, dense: dense, wb: wbAlloc}
	nLeaves := (nBlocks + leafBlocks - 1) / leafBlocks
	b.top = make([]atomic.Pointer[leafDir], (nLeaves+dirFanout-1)/dirFanout)
	var total, prealloc int64
	if dense {
		_, wOff, zOff, t := bitmapLayout(nBlocks)
		total, prealloc, b.zw = t, t, (zOff-wOff)/8
	} else {
		_, b.leafOff, total = leafLayout(nBlocks)
		prealloc, b.zw = b.leafOff, leafWords
	}
	if !fresh && st.Size() != total {
		return nil, fmt.Errorf("bitmap %s: size %d, want %d", path, st.Size(), total)
	}
	// The header and the directory (or, for the dense layout, all of it:
	// also for a file an older vold left sparse, or one an operator punched
	// holes in) are allocated now. When the disk can not hold them with its
	// reserve left over, the open fails here, before anything is allocated.
	need := prealloc
	if !fresh {
		var us unix.Stat_t
		if err := unix.Fstat(int(f.Fd()), &us); err == nil {
			need = prealloc - min(us.Blocks*512, prealloc)
		}
	}
	if err := checkSpace(filepath.Dir(path), need); err != nil {
		return nil, fmt.Errorf("bitmap %s: %w", path, err)
	}
	if fresh {
		if err := f.Truncate(total); err != nil {
			return nil, err
		}
	}
	if err := unix.Fallocate(int(f.Fd()), 0, 0, prealloc); err != nil {
		if errors.Is(err, unix.ENOSPC) {
			err = fmt.Errorf("%w: %w", ErrHostDiskFull, err)
		}
		return nil, fmt.Errorf("bitmap %s: allocate %d bytes: %w", path, prealloc, err)
	}
	mem, err := syscall.Mmap(int(f.Fd()), 0, int(total), syscall.PROT_READ|syscall.PROT_WRITE, syscall.MAP_SHARED)
	if err != nil {
		return nil, fmt.Errorf("bitmap %s: map %d bytes: %w", path, total, err)
	}
	b.mem, b.addr, b.size = mem, uintptr(unsafe.Pointer(&mem[0])), uintptr(len(mem))
	if fresh {
		magic := bitmapMagicLeaves
		if dense {
			magic = bitmapMagic
		}
		copy(mem[0:4], magic[:])
		binary.LittleEndian.PutUint64(mem[8:], uint64(nBlocks))
	}
	if dense {
		b.openDense()
	} else {
		b.dir = unsafe.Slice((*uint64)(unsafe.Pointer(&mem[bitmapHeader])), (nLeaves+63)/64)
		if !fresh {
			b.openLeaves()
		}
	}
	return b, nil
}

// openLeaves loads the leaves the directory names.
func (b *epochBitmap) openLeaves() {
	var n int64
	for wi, w := range b.dir {
		for w != 0 {
			li := int64(wi)*64 + int64(bits.TrailingZeros64(w))
			w &= w - 1
			d := b.dirOf(li)
			d.bits[li%dirFanout].Store(b.leafWord(li))
			n += b.rebuild(li)
		}
	}
	b.setUnits.Store(n)
}

// openDense loads the leaves of a dense file whose summary marks a block.
func (b *epochBitmap) openDense() {
	sOff, _, _, _ := bitmapLayout(b.nBlocks)
	b.summary = b.mem[sOff : sOff+b.nBlocks]
	var n int64
	for blk := int64(0); blk < b.nBlocks; blk++ {
		if b.summary[blk] == 0 {
			continue
		}
		li := blk / leafBlocks
		d := b.dirOf(li)
		d.bits[li%dirFanout].Store(b.leafWord(li))
		d.touched[li%dirFanout].Or(1 << (blk % leafBlocks))
		for u := blk * unitsPerBlock; u < (blk+1)*unitsPerBlock; u += 64 {
			wp, zp := b.words(u)
			n += int64(bits.OnesCount64(atomic.LoadUint64(wp) | atomic.LoadUint64(zp)))
		}
	}
	b.setUnits.Store(n)
}

// rebuild recomputes leaf li's touched blocks from its bits and returns how
// many units are set.
func (b *epochBitmap) rebuild(li int64) int64 {
	var n int64
	var touched uint64
	for blk := int64(0); blk < leafBlocks; blk++ {
		var any uint64
		u0 := (li*leafBlocks + blk) * unitsPerBlock
		for u := u0; u < u0+unitsPerBlock; u += 64 {
			wp, zp := b.words(u)
			x := atomic.LoadUint64(wp) | atomic.LoadUint64(zp)
			n += int64(bits.OnesCount64(x))
			any |= x
		}
		if any != 0 {
			touched |= 1 << blk
		}
	}
	b.dirOf(li).touched[li%dirFanout].Or(touched)
	return n
}

// leafWord is leaf li's first written word in the mapping.
func (b *epochBitmap) leafWord(li int64) *uint64 {
	if b.dense {
		_, wOff, _, _ := bitmapLayout(b.nBlocks)
		return (*uint64)(unsafe.Pointer(&b.mem[wOff+li*leafWords*8]))
	}
	return (*uint64)(unsafe.Pointer(&b.mem[b.leafOff+li*leafBytes]))
}

// dirOf returns leaf li's directory page, creating it.
func (b *epochBitmap) dirOf(li int64) *leafDir {
	t := &b.top[li/dirFanout]
	if d := t.Load(); d != nil {
		return d
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	d := t.Load()
	if d == nil {
		d = new(leafDir)
		t.Store(d)
	}
	return d
}

// words returns the written and zero words holding unit u, nil when no unit
// of its leaf was ever set.
func (b *epochBitmap) words(u int64) (w, z *uint64) {
	d := b.top[u/(leafUnits*dirFanout)].Load()
	if d == nil {
		return nil, nil
	}
	p := d.bits[(u/leafUnits)%dirFanout].Load()
	if p == nil {
		return nil, nil
	}
	i := (u % leafUnits) / 64
	return (*uint64)(unsafe.Add(unsafe.Pointer(p), i*8)), (*uint64)(unsafe.Add(unsafe.Pointer(p), (b.zw+i)*8))
}

// reserve makes sure every leaf of units [u0, u1) has its page allocated, so
// setting their bits can not fault. It fails (ENOSPC on a full disk) before
// anything is stored.
func (b *epochBitmap) reserve(u0, u1 int64) error {
	if u1 <= u0 {
		return nil
	}
	for li := u0 / leafUnits; li <= (u1-1)/leafUnits; li++ {
		d := b.dirOf(li)
		if d.bits[li%dirFanout].Load() != nil {
			continue
		}
		if err := b.allocLeaf(li, d); err != nil {
			return err
		}
	}
	return nil
}

func (b *epochBitmap) allocLeaf(li int64, d *leafDir) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if d.bits[li%dirFanout].Load() != nil {
		return nil
	}
	if !b.dense {
		// A leaf is exactly one page (leafPageOK), so no store into
		// another leaf's page can land in this allocation's hole.
		if err := unix.Fallocate(int(b.f.Fd()), 0, b.leafOff+li*leafBytes, leafBytes); err != nil {
			return fmt.Errorf("epoch bitmap: allocate leaf %d: %w", li, err)
		}
		orWord(&b.dir[li/64], 1<<(li%64))
	}
	d.bits[li%dirFanout].Store(b.leafWord(li))
	return nil
}

// bump marks blocks [b0, b1] written, after the bytes landed.
func (b *epochBitmap) bump(b0, b1 int64) {
	if !b.wb {
		return
	}
	for blk := max(b0, 0); blk <= b1 && blk < b.nBlocks; blk++ {
		li := blk / leafBlocks
		sp := &b.dirOf(li).seq[li%dirFanout]
		s := sp.Load()
		if s == nil {
			sp.CompareAndSwap(nil, new([leafBlocks]atomic.Uint64))
			s = sp.Load()
		}
		s[blk%leafBlocks].Add(1)
	}
}

// wseqOf is block blk's write sequence.
func (b *epochBitmap) wseqOf(blk int64) uint64 {
	if !b.wb || blk < 0 || blk >= b.nBlocks {
		return 0
	}
	li := blk / leafBlocks
	d := b.top[li/dirFanout].Load()
	if d == nil {
		return 0
	}
	s := d.seq[li%dirFanout].Load()
	if s == nil {
		return 0
	}
	return s[blk%leafBlocks].Load()
}

func popcount(x uint64) int { return bits.OnesCount64(x) }

func orWord(p *uint64, mask uint64) (old uint64) {
	for {
		old = atomic.LoadUint64(p)
		if old&mask == mask || atomic.CompareAndSwapUint64(p, old, old|mask) {
			return old
		}
	}
}

func andNotWord(p *uint64, mask uint64) {
	for {
		old := atomic.LoadUint64(p)
		if old&mask == 0 || atomic.CompareAndSwapUint64(p, old, old&^mask) {
			return
		}
	}
}

// state returns the unit's state.
func (b *epochBitmap) state(u int64) int {
	wp, zp := b.words(u)
	if wp == nil {
		return unitNone
	}
	m := uint64(1) << (u % 64)
	if atomic.LoadUint64(wp)&m != 0 {
		return unitWritten
	}
	if atomic.LoadUint64(zp)&m != 0 {
		return unitZero
	}
	return unitNone
}

// blockTouched reports whether any unit of block blk is set.
func (b *epochBitmap) blockTouched(blk int64) bool {
	li := blk / leafBlocks
	d := b.top[li/dirFanout].Load()
	return d != nil && d.touched[li%dirFanout].Load()&(1<<(blk%leafBlocks)) != 0
}

// touch marks block blk as touched (a journal replay's units). Memory only
// in the leaf layout; the dense layout keeps its summary byte too.
func (b *epochBitmap) touch(blk int64) {
	li := blk / leafBlocks
	t := &b.dirOf(li).touched[li%dirFanout]
	if bit := uint64(1) << (blk % leafBlocks); t.Load()&bit == 0 {
		t.Or(bit)
	}
	if b.summary != nil {
		p := (*uint32)(unsafe.Pointer(&b.summary[blk&^3]))
		mask := uint32(1) << (8 * (blk & 3))
		for {
			old := atomic.LoadUint32(p)
			if old&mask != 0 || atomic.CompareAndSwapUint32(p, old, old|mask) {
				return
			}
		}
	}
}

// setWritten marks units [u0, u1) as written. The data must already be in the
// overlay file: a reissued request after a crash only ever sees a bit that
// points at bytes that exist. It fails, setting nothing, only when a leaf's
// page can not be allocated.
func (b *epochBitmap) setWritten(u0, u1 int64) error {
	return b.set(u0, u1, false)
}

// setZero marks units [u0, u1) as reading zero.
func (b *epochBitmap) setZero(u0, u1 int64) error {
	return b.set(u0, u1, true)
}

func (b *epochBitmap) set(u0, u1 int64, zero bool) error {
	if err := b.reserve(u0, u1); err != nil {
		return err
	}
	for u := u0; u < u1; {
		lo := u % 64
		hi := min(int64(64), lo+(u1-u))
		mask := wordMask(lo, hi)
		b.touch(u / unitsPerBlock)
		on, off := b.words(u)
		if zero {
			on, off = off, on
		}
		prev := atomic.LoadUint64(off) & mask
		old := orWord(on, mask)
		andNotWord(off, mask)
		b.setUnits.Add(int64(popcount(mask &^ old &^ prev)))
		u += hi - lo
	}
	return nil
}

func wordMask(lo, hi int64) uint64 {
	if hi-lo == 64 {
		return ^uint64(0)
	}
	return ((uint64(1) << (hi - lo)) - 1) << lo
}

// dirtyBlocks lists the blocks with at least one set unit.
func (b *epochBitmap) dirtyBlocks() []int64 {
	var out []int64
	for ti := range b.top {
		d := b.top[ti].Load()
		if d == nil {
			continue
		}
		for i := range d.touched {
			li := int64(ti)*dirFanout + int64(i)
			for t := d.touched[i].Load(); t != 0; t &= t - 1 {
				if blk := li*leafBlocks + int64(bits.TrailingZeros64(t)); blk < b.nBlocks {
					out = append(out, blk)
				}
			}
		}
	}
	return out
}

// empty reports whether nothing was written in this epoch.
func (b *epochBitmap) empty() bool { return b.setUnits.Load() == 0 }

// dirtyExtents lists the set units as byte ranges, merged when adjacent.
func (b *epochBitmap) dirtyExtents() []Extent {
	var out []Extent
	for _, blk := range b.dirtyBlocks() {
		for u := blk * unitsPerBlock; u < (blk+1)*unitsPerBlock; u++ {
			if b.state(u) == unitNone {
				continue
			}
			off := u * UnitSize
			if n := len(out); n > 0 && out[n-1].Off+out[n-1].Len == off {
				out[n-1].Len += UnitSize
			} else {
				out = append(out, Extent{Off: off, Len: UnitSize})
			}
		}
	}
	return out
}

func (b *epochBitmap) sync() error {
	_, _, errno := syscall.Syscall(syscall.SYS_MSYNC, uintptr(unsafe.Pointer(&b.mem[0])), uintptr(len(b.mem)), syscall.MS_SYNC)
	if errno != 0 {
		return errno
	}
	return nil
}

func (b *epochBitmap) close() {
	if b.mem != nil {
		syscall.Munmap(b.mem)
		b.mem = nil
	}
	b.f.Close()
}
