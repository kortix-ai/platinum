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
//   - at most metaPrefetchParallel fetches on the host at once (metaSem);
//     past it a miss prefetches nothing;
//   - none while a commit uploads (commitUploads), as the write-behind does,
//     and none once the cache stops admitting blocks.
//
// The geometry (superblock, descriptors: block 0 for any size a volume
// has) is read once per image size, in the background. Directory blocks
// are only known by reading every used inode table; the mount scans them
// once its prefetches have made the tables local, and adds them to the set.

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
	// host: room for one miss's window and a half.
	metaPrefetchParallel = int(envInt("VOLD_META_PREFETCH_PARALLEL", 64))
)

// metaRetry is how long a mount waits before reading its geometry again
// after a failure, and between attempts at the directory scan.
const metaRetry = 5 * time.Second

// mountMeta is a mount's metadata map.
type mountMeta struct {
	size   int64
	geom   *ext4Geom // nil: not ext4, or the read failed (retry after retryAt)
	blocks []int64   // sorted image blocks holding metadata
	tables []int64   // of those, the used inode tables
	dirs   bool      // blocks include the directory blocks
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
	if metaPrefetchWindow <= 0 || m.d.metaSem == nil || m.d.ctx.Err() != nil {
		return
	}
	ls := m.ls.Load()
	base := ls.base
	if base.FS.Type != "" && base.FS.Type != "ext4" {
		return
	}
	mm := m.meta.cur.Load()
	if mm == nil || mm.size != base.SizeBytes {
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
		b := blocks[j]
		if b >= int64(len(base.Blocks)) {
			return true
		}
		sha := base.Blocks[b]
		if sha.IsZero() {
			return true
		}
		return m.d.prefetchMetaBlock(m, org, sha)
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
func (d *Daemon) prefetchMetaBlock(m *Mount, org string, sha Sha) bool {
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
	ctx := d.format(d.lane(d.ctx, "ra/meta/"+m.key()), m.st.Policy.Format)
	go func() {
		defer func() { <-d.metaSem }()
		_ = safely(func() error {
			_, err := d.l1.Ensure(ctx, org, h, func(c context.Context) ([]byte, error) {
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
func (m *Mount) metaReader(ctx context.Context, base *ImageMap) func(off int64, p []byte) error {
	ctx = m.d.format(m.d.lane(ctx, "ra/meta/"+m.key()), m.st.Policy.Format)
	org, useL2 := m.org(), m.st.Policy.L2
	return func(off int64, p []byte) error {
		for len(p) > 0 {
			blk := off / BlockSize
			if blk >= int64(len(base.Blocks)) {
				return errors.New("read past the image")
			}
			in := off % BlockSize
			n := min(int64(len(p)), BlockSize-in)
			if s := base.Blocks[blk]; s.IsZero() {
				clear(p[:n])
			} else if _, err := m.d.readBlock(ctx, org, s, p[:n], in, useL2); err != nil {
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
		mm := &mountMeta{size: base.SizeBytes}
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
			if prev == nil || prev.geom != nil || prev.size != base.SizeBytes {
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
		if b < int64(len(base.Blocks)) {
			if s := base.Blocks[b]; !s.IsZero() && !m.d.l1.Has(org, s.String()) {
				return
			}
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
		err := safely(func() error {
			dirs, err := mm.geom.dirBlocks(ctx, m.metaReader(ctx, base), 4)
			if err != nil {
				return err
			}
			set := make(blockSet, len(mm.blocks)+len(dirs))
			for _, b := range mm.blocks {
				set[b] = true
			}
			for _, b := range dirs {
				set[b] = true
			}
			next.blocks, next.dirs = set.sorted(), true
			return nil
		})
		if err != nil {
			next.retryAt = time.Now().Add(metaRetry)
			log.Printf("[vold] %s directory scan: %v", m.key(), err)
		}
		m.meta.cur.CompareAndSwap(mm, &next)
	}()
}
