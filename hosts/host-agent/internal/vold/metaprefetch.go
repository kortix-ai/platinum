package vold

// Metadata prefetch on demand misses. A fresh fork's first reads are a walk
// of the filesystem (the container runtime's setup, a `find`, a package
// manager's scan): small reads scattered over the inode tables, the bitmaps
// and the directory blocks, one at a time. Each misses the block cache and
// waits for a whole 1 MiB block from the store, and none of them is
// sequential, so the stream readahead (mount.go) never opens a window. The
// walk runs at one store round trip per block.
//
// The filesystem's geometry says where that metadata is. When a mount's
// cold read lands in a metadata block, the next metaPrefetchWindow metadata
// blocks (and a quarter as many behind it) are fetched in parallel, so the
// walk's next misses are already local. Bounds:
//   - a lane of its own ("ra/meta/<mount>"): not a demand lane, so it never
//     takes the slots kept for guest reads, and the store serves it in turn
//     with every other lane;
//   - at most metaSlots fetches on the host at once (metaSem), a quarter of
//     the store's request budget, so most of the store's slots stay for
//     guest reads, commits and the other lanes; past it a miss prefetches
//     nothing;
//   - none while a commit uploads (commitUploads), as the write-behind does,
//     none once the cache stops admitting blocks, and none once the mount
//     closes.
//
// The geometry (superblock, descriptors: block 0 for any size a volume
// has) is read once per base image, in the background. Directory blocks
// are only known by reading every used inode table; the mount scans them
// once its prefetches have made the tables local, and adds them to the set.
// The image is the guest's, so the parser (ext4meta.go) bounds what it
// allocates and reads by the kernel's own limits.

import (
	"context"
	"errors"
	"io/fs"
	"log"
	"sort"
	"sync/atomic"
	"time"
)

var (
	// metaPrefetchWindow is how many metadata blocks after a missed one are
	// fetched (and a quarter as many before it); 0 turns the prefetch off.
	metaPrefetchWindow = int(envInt("VOLD_META_PREFETCH_WINDOW", 32))
	// metaPrefetchParallel bounds the metadata prefetches in flight on the
	// host; 0 (the default) is metaSlots of the store's parallelism.
	metaPrefetchParallel = int(envInt("VOLD_META_PREFETCH_PARALLEL", 0))
)

// metaSlots is the host's metadata prefetch bound for a store that runs
// parallelism requests at once: a quarter of them.
func metaSlots(parallelism int) int {
	if metaPrefetchParallel > 0 {
		return metaPrefetchParallel
	}
	return max(1, parallelism/4)
}

// metaDirTries is how many directory scans a mount runs on one base before
// it keeps what it found.
const metaDirTries = 3

// metaRetry is how long a mount waits before reading its geometry again
// after a failure, and between attempts at the directory scan.
const metaRetry = 5 * time.Second

// mountMeta is a mount's metadata map.
type mountMeta struct {
	base   *ImageMap // the base image the map was read from
	geom   *ext4Geom // nil: not ext4, or the read failed (retry after retryAt)
	blocks []int64   // sorted image blocks holding metadata
	tables []int64   // of those, the used inode tables
	dirs   bool      // blocks include the directory blocks
	tries  int       // directory scans run
	// retryAt: when a failed read, or the next directory scan, may run.
	retryAt time.Time
}

// metaState is the per-mount part (Mount.meta).
type metaState struct {
	cur     atomic.Pointer[mountMeta]
	loading atomic.Bool
	// dirCheck: when the mount last checked whether its inode tables are
	// local (unix nanos), so a run of misses checks once a second.
	dirCheck atomic.Int64
}

// noteMetaMiss runs after a cold base read of image block blk.
func (m *Mount) noteMetaMiss(blk int64) {
	if metaPrefetchWindow <= 0 || m.d.metaSem == nil || m.d.ctx.Err() != nil || m.closed.Load() {
		return
	}
	ls := m.ls.Load()
	base := ls.base
	if base.FS.Type != "" && base.FS.Type != "ext4" {
		return
	}
	mm := m.meta.cur.Load()
	if mm == nil || mm.base != base {
		m.loadMeta(base, mm)
		return
	}
	if mm.geom == nil {
		if time.Now().After(mm.retryAt) {
			m.loadMeta(base, mm)
		}
		return
	}
	i := sort.Search(len(mm.blocks), func(i int) bool { return mm.blocks[i] >= blk })
	if i < len(mm.blocks) && mm.blocks[i] == blk {
		m.prefetchMeta(base, mm.blocks, i)
	}
	if !mm.dirs && time.Now().After(mm.retryAt) {
		m.scanDirs(base, mm)
	}
}

// prefetchMeta fetches the metadata blocks around blocks[i].
func (m *Mount) prefetchMeta(base *ImageMap, blocks []int64, i int) {
	org := m.org()
	issue := func(j int) bool {
		// On the read path: a block whose map segment is not in memory is
		// not prefetched.
		sha, ok := base.Peek(blocks[j])
		if !ok || sha.IsZero() {
			return true
		}
		b := blocks[j]
		return m.d.prefetchMetaBlock(m, org, sha, base, b)
	}
	ahead, behind := metaPrefetchWindow, max(1, metaPrefetchWindow/4)
	for k := 1; k <= ahead; k++ {
		if m.d.commitUploads.Load() > 0 {
			return
		}
		if j := i + k; j < len(blocks) && !issue(j) {
			return
		}
		if k <= behind {
			if j := i - k; j >= 0 && !issue(j) {
				return
			}
		}
	}
}

// prefetchMetaBlock fetches one block into L1 in the background. It reports
// false when the host's metadata prefetch slots are all taken.
func (d *Daemon) prefetchMetaBlock(m *Mount, org string, sha Sha, base *ImageMap, blk int64) bool {
	h := sha.String()
	if d.l1.Has(org, h) {
		return true
	}
	if !d.l1.admits() {
		return false
	}
	select {
	case d.metaSem <- struct{}{}:
	default:
		return false
	}
	useL2 := m.st.Policy.L2
	ctx := m.readCtx(d.lane(d.ctx, "ra/meta/"+m.key()))
	go func() {
		defer func() { <-d.metaSem }()
		if m.closed.Load() || d.commitUploads.Load() > 0 {
			return
		}
		_ = safely(func() error {
			_, err := d.ensureImageBlock(ctx, org, base, blk, sha, m.policy().Format, func(c context.Context) ([]byte, error) {
				b, err := d.fetch(c, org, h, useL2)
				if err != nil && !useL2 && errors.Is(err, fs.ErrNotExist) && d.l2.c != nil {
					// A fast-acked block is on the L2 before it is in S3.
					return d.l2.get(c, org, h)
				}
				return b, err
			})
			if err == nil {
				d.metaPrefetched.Add(1)
			}
			return err
		})
	}()
	return true
}

// metaReader reads the base image through L1, in the mount's metadata lane.
// A block it has to fetch takes a metaSem slot first, so the background
// reads stay inside the host's metadata prefetch bound. It stops once the
// mount closes.
func (m *Mount) metaReader(ctx context.Context, base *ImageMap) func(off int64, p []byte) error {
	ctx = m.readCtx(m.d.lane(ctx, "ra/meta/"+m.key()))
	org, useL2 := m.org(), m.st.Policy.L2
	read := func(s Sha, blk int64, p []byte, in int64) error {
		if m.d.metaSem != nil && !m.d.l1.Has(org, s.String()) {
			select {
			case m.d.metaSem <- struct{}{}:
				defer func() { <-m.d.metaSem }()
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		_, err := m.d.readImageBlock(ctx, org, base, blk, s, p, in, useL2, m.policy().Format)
		return err
	}
	return func(off int64, p []byte) error {
		for len(p) > 0 {
			if m.closed.Load() {
				return ErrClosed
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			blk := off / BlockSize
			if blk >= base.NBlocks() {
				return errors.New("read past the image")
			}
			in := off % BlockSize
			n := min(int64(len(p)), BlockSize-in)
			s, err := base.Get(ctx, blk)
			if err != nil {
				return err
			}
			if s.IsZero() {
				clear(p[:n])
			} else if err := read(s, blk, p[:n], in); err != nil {
				return err
			}
			p, off = p[n:], off+n
		}
		return nil
	}
}

// loadMeta reads the geometry of base in the background (one at a time per
// mount).
func (m *Mount) loadMeta(base *ImageMap, prev *mountMeta) {
	if !m.meta.loading.CompareAndSwap(false, true) {
		return
	}
	go func() {
		defer m.meta.loading.Store(false)
		ctx, cancel := context.WithTimeout(m.d.ctx, time.Minute)
		defer cancel()
		mm := &mountMeta{base: base}
		err := safely(func() error {
			g, err := readExt4Geom(m.metaReader(ctx, base), base.SizeBytes)
			if err != nil {
				return err
			}
			mm.geom, mm.blocks, mm.tables = g, g.metaBlocks(), g.tableBlocks()
			return nil
		})
		if err != nil {
			mm.retryAt = time.Now().Add(metaRetry)
			if prev == nil || prev.geom != nil || prev.base != base {
				log.Printf("[vold] %s metadata map: %v", m.key(), err)
			}
		}
		m.meta.cur.Store(mm)
	}()
}

// scanDirs adds the directory blocks to the mount's metadata map once the
// inode tables are all local (the scan then reads only the cache).
func (m *Mount) scanDirs(base *ImageMap, mm *mountMeta) {
	now := time.Now().UnixNano()
	if last := m.meta.dirCheck.Load(); now-last < int64(time.Second) || !m.meta.dirCheck.CompareAndSwap(last, now) {
		return
	}
	org := m.org()
	for _, b := range mm.tables {
		// On the read path: a table whose map segment is not in memory is
		// taken as not cached yet.
		if s, ok := base.Peek(b); !ok || !s.IsZero() && !m.d.l1.Has(org, s.String()) {
			return
		}
	}
	if !m.meta.loading.CompareAndSwap(false, true) {
		return
	}
	go func() {
		defer m.meta.loading.Store(false)
		ctx, cancel := context.WithTimeout(m.d.ctx, time.Minute)
		defer cancel()
		next := *mm
		next.tries++
		err := safely(func() error {
			dirs, err := mm.geom.dirBlocks(ctx, m.metaReader(ctx, base), 4)
			// A scan that read part of the tables keeps what it found;
			// after metaDirTries it stops trying for the rest.
			set := make(blockSet, len(mm.blocks)+len(dirs))
			for _, b := range mm.blocks {
				set[b] = true
			}
			for _, b := range dirs {
				set[b] = true
			}
			next.blocks = set.sorted()
			next.dirs = err == nil || next.tries >= metaDirTries
			return err
		})
		if err != nil {
			if !next.dirs {
				next.retryAt = time.Now().Add(metaRetry)
			}
			if !m.closed.Load() {
				log.Printf("[vold] %s directory scan: %v", m.key(), err)
			}
		}
		m.meta.cur.CompareAndSwap(mm, &next)
	}()
}
