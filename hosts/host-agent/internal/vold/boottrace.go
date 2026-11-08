//go:build linux

package vold

// Boot-trace prefetch. A cold fork's first minutes are a walk the guest has
// made before: the same bolt DB pages, the same layer metadata, the same
// config files, read one 1 MiB block at a time, each a store round trip.
// Those reads are scattered, so neither the stream readahead nor a pack's
// neighbours help, and the metadata prefetch only knows the ext4 metadata.
//
// So a mount records which image blocks its guest reads first (its startup
// set) and stores that list with the commit. The next mount of that image,
// or of an image made from it, fetches the list in parallel into L1 as it
// opens, and the guest's reads become cache hits.
//
// Borrowed:
//   - The list of what a start reads, replayed in that order before it is
//     asked for: containerd stargz-snapshotter's eStargz prioritized files
//     and the prefetch landmark (estargz.go: files read first sit before
//     ".prefetch.landmark" and are fetched in one go at mount), which
//     `ctr-remote optimize` records by running the image once; and
//     CernVM-FS preloading, which fills the cache from a list ahead of use.
//     Here the list is of image blocks, not files, so it does not depend on
//     the filesystem or on the volume's storage format.
//   - A hint, never a promise: Linux readahead and posix_fadvise(WILLNEED)
//     only start reads into the page cache; the read itself still goes
//     through the normal path. Every prefetched block is fetched by its sha
//     through the same verified, single-flight L1 path as a guest read (a
//     guest read of a block in flight joins it), so a wrong or stale trace
//     costs bandwidth, never correctness.
//   - Recording the first touches only (the kernel's readahead state and
//     the stargz optimizer both look at first access): a block's later
//     reads add nothing.
//
// Recording: from a fresh mount's first base read until traceWindow later
// or traceMaxBlocks distinct blocks (or the mount closes), the first read of
// each block is appended to an in-memory list (a set and a slice behind one
// mutex, as the stream readahead's state is). Then it is merged with the
// trace the mount inherited and written once: beside the image in the host's
// data dir, and as boottrace.bin in the commit's directory in S3. Each later
// commit of the mount gets a copy, so a lineage keeps it, and the control
// plane copies it with image.json when it forks or restores.
//
// Only what is stable is prefetched. Each entry keeps which of the last 8
// recorded mounts read it (a bit per mount, shifted at each merge, so a
// block nobody reads ages out), and a block is prefetched only when at least
// traceStableMounts of the last traceStableOf mounts read it: a startup set
// read every time qualifies from the third mount on, a one-off read never
// does. And the trace remembers how its last prefetch did: a prefetch fetches
// its boot set (the stable blocks the last mount read too), then other blocks
// up to the larger of the boot set and what the last one saw read, plus
// traceSlackBlocks (never more than twice what it read plus
// traceGrowBlocks). The blocks past the boot set are fetched only while no
// read on the host waits on a fetch, and skipped from the first that finds
// one waiting. One whose blocks were hardly read (under 1 in traceSkipBelow) makes the
// next mounts skip the prefetch (1, 2, 4 ... traceMaxSkip mounts), while
// still recording. An unhelpful trace costs one mount's prefetch, not every
// mount's, and a prefetch the guest uses is never skipped.
//
// What was just written is prefetched too. A checkpoint handoff is a
// writer saving a large file and a new sandbox, on any host, opening the
// commit and reading the file back: its blocks were never read by any
// mount, so no trace has them, and a cold sequential read of them goes at
// the readahead's pace. The commit knows them: each commit stores, in the
// same file, its recent blocks (the blocks the mount's commits wrote, the
// newest commit's first, then the list the mount opened with, at most
// traceMaxBlocks). A commit with an intent stores it while its blocks
// upload, so it is usually in the commit's directory by the time the commit
// is visible (a small commit without one stores it after landing, as the
// rest of the trace always was); the control plane copies it with the
// commit on a fork, and drops it with the intent of a commit that never
// landed. A fresh mount fetches them after the stable blocks, in ascending
// block order (the order a read of a file mostly goes in), under the same
// bounds, backoff and verification as the rest of the trace.
//
// Prefetch: the chosen blocks run through the prewarm (prewarm.go) in trace
// order, in a lane of its own ("pf/<volume>") that is not a demand lane, so
// the store's slots kept for guest reads stay free. It is bounded by
// traceBudget and the prewarm's own bounds (VOLD_PREWARM_PARALLEL workers, a
// quarter of the cache, none once the cache refuses blocks), by traceSlots
// traces at once on the host, and past traceUploadWorkers of its workers it
// waits while a commit uploads. It stops when the mount closes.

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"io/fs"
	"log"
	"math/bits"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// traceFile is the trace's name in a commit's directory.
	traceFile = "boottrace.bin"
	// traceMagic starts an encoded trace; traceVersion follows it.
	traceMagic   = "PTBT"
	traceVersion = 3
	// traceMaxBlocks bounds a trace (and so its prefetch: 4 GiB).
	traceMaxBlocks = 4096
	// A block is prefetched once traceStableMounts of the last
	// traceStableOf recorded mounts read it; one none of them read is
	// dropped.
	traceStableMounts = 2
	traceStableOf     = 4
	// traceGrowBlocks: a prefetch takes at most twice the blocks the last
	// prefetch saw read, plus these.
	traceGrowBlocks = 64
	// traceSlackBlocks: a prefetch takes at most the larger of its boot set
	// and what the last prefetch saw read, plus these.
	traceSlackBlocks = 32
	// traceRecentFirst bounds the recent blocks of a prefetch that has no
	// feedback yet (the trace was never prefetched): 1 GiB. Once a prefetch
	// has run, the recent blocks share its limit with the traced ones.
	traceRecentFirst = 1024
	// traceSkipBelow: a prefetch whose guest read fewer than 1 in this many
	// of its blocks makes the next mounts skip theirs. One read better than
	// that is never skipped; the usage limit shrinks what it left unread.
	traceSkipBelow = 8
	// traceMaxSkip bounds the mounts a poor prefetch makes skip theirs.
	traceMaxSkip = 16
	// traceLocalKeep bounds the traces kept in the data dir.
	traceLocalKeep = 512
	// traceUploadWorkers keep prefetching while a commit uploads; the
	// rest of the prefetch's workers wait, polling every traceUploadPoll.
	traceUploadWorkers = 4
	traceUploadPoll    = 50 * time.Millisecond
	// tracePrefetchTimeout bounds one prefetch.
	tracePrefetchTimeout = 2 * time.Minute
)

var (
	// traceWindow is how long after its first base read a mount records.
	traceWindow = 3 * time.Minute
	// traceBudget bounds the bytes one trace prefetch fetches.
	traceBudget int64 = traceMaxBlocks * BlockSize
	// traceSlots bounds the trace prefetches running on the host.
	traceSlots = make(chan struct{}, 4)
)

// traceEntry is one block of a trace: an image block index, and which of
// the last 8 recorded mounts read it (bit 0: the latest).
type traceEntry struct {
	Blk  int64
	Seen uint8
}

// stable reports whether the entry's block is prefetched.
func (e traceEntry) stable() bool {
	return bits.OnesCount8(e.Seen&(1<<traceStableOf-1)) >= traceStableMounts
}

// isBoot reports whether the entry is of the boot set: stable, and read by
// the latest recorded mount too.
func (e traceEntry) isBoot() bool { return e.stable() && e.Seen&1 != 0 }

// bootLen is how many of plan's blocks, its first, are the boot set.
func (d *bootTraceDoc) bootLen() int {
	n := 0
	for _, e := range d.Entries {
		if n < traceMaxBlocks && e.isBoot() {
			n++
		}
	}
	return n
}

// bootTraceDoc is a stored trace.
type bootTraceDoc struct {
	Entries []traceEntry
	// Fetched and Used: how many blocks the last prefetch took, and how many
	// of those its guest then read (Fetched 0: none ran).
	Fetched, Used uint32
	// Skip: the mounts left that do not prefetch; Backoff: how many the
	// next poor prefetch makes skip.
	Skip, Backoff uint8
	// Recent: the blocks the commit's lineage wrote last, newest first
	// (version 3; a version 2 trace has none).
	Recent []int64
}

// plan is what a mount with this trace prefetches, in order.
func (d *bootTraceDoc) plan() []int64 {
	if d == nil || d.Skip > 0 {
		return nil
	}
	var out []int64
	in := map[int64]bool{}
	// The boot set: stable blocks the last recorded mount read as well.
	// Every mount reads them, so they are prefetched whatever the limit;
	// the limit shrinks only the rest.
	for _, e := range d.Entries {
		if len(out) == traceMaxBlocks {
			break
		}
		if e.isBoot() {
			out = append(out, e.Blk)
			in[e.Blk] = true
		}
	}
	limit := traceMaxBlocks
	if d.Fetched > 0 {
		used := int(d.Used)
		limit = min(limit, 2*used+traceGrowBlocks, max(len(out), used)+traceSlackBlocks)
	}
	limit = max(limit, len(out))
	for _, e := range d.Entries {
		if len(out) >= limit {
			break
		}
		if e.stable() && !in[e.Blk] {
			out = append(out, e.Blk)
			in[e.Blk] = true
		}
	}
	recent := slices.Clone(d.Recent)
	slices.Sort(recent)
	// Recent blocks obey the same limit as the traced ones, so a prefetch
	// whose blocks went unread shrinks them too; before any feedback they
	// are held to traceRecentFirst.
	rlimit := limit
	if d.Fetched == 0 {
		rlimit = min(limit, len(out)+traceRecentFirst)
	}
	for _, b := range recent {
		if len(out) >= rlimit {
			break
		}
		if !in[b] {
			in[b] = true
			out = append(out, b)
		}
	}
	return out
}

// encodeTrace: magic, version, Fetched, Used, Skip, Backoff, the entry
// count, then per entry the zig-zag varint delta from the previous block
// and its Seen byte, then the recent count and each recent block's zig-zag
// varint delta from the one before, then a CRC-32 of everything before it.
func encodeTrace(d bootTraceDoc) []byte {
	b := make([]byte, 0, 24+len(d.Entries)*4)
	b = append(b, traceMagic...)
	b = append(b, traceVersion)
	b = binary.AppendUvarint(b, uint64(d.Fetched))
	b = binary.AppendUvarint(b, uint64(d.Used))
	b = append(b, d.Skip, d.Backoff)
	b = binary.AppendUvarint(b, uint64(len(d.Entries)))
	prev := int64(0)
	for _, e := range d.Entries {
		b = binary.AppendVarint(b, e.Blk-prev)
		b = append(b, e.Seen)
		prev = e.Blk
	}
	b = binary.AppendUvarint(b, uint64(len(d.Recent)))
	prev = 0
	for _, blk := range d.Recent {
		b = binary.AppendVarint(b, blk-prev)
		prev = blk
	}
	return binary.LittleEndian.AppendUint32(b, crc32.ChecksumIEEE(b))
}

var errBadTrace = errors.New("vold: malformed boot trace")

// decodeTrace parses an encoded trace. It refuses anything torn, of another
// version, or longer than traceMaxBlocks; block numbers are not checked
// against an image here (the prefetch skips those past its end).
func decodeTrace(b []byte) (*bootTraceDoc, error) {
	if len(b) < len(traceMagic)+1+5+4 || string(b[:len(traceMagic)]) != traceMagic {
		return nil, errBadTrace
	}
	body, sum := b[:len(b)-4], binary.LittleEndian.Uint32(b[len(b)-4:])
	if crc32.ChecksumIEEE(body) != sum {
		return nil, errBadTrace
	}
	ver := body[len(traceMagic)]
	if ver != traceVersion && ver != 2 {
		return nil, fmt.Errorf("vold: boot trace version %d", ver)
	}
	p := body[len(traceMagic)+1:]
	uv := func() (uint64, bool) {
		v, k := binary.Uvarint(p)
		if k <= 0 {
			return 0, false
		}
		p = p[k:]
		return v, true
	}
	d := &bootTraceDoc{}
	f, ok1 := uv()
	u, ok2 := uv()
	if !ok1 || !ok2 || f > traceMaxBlocks || u > f || len(p) < 2 {
		return nil, errBadTrace
	}
	d.Fetched, d.Used, d.Skip, d.Backoff = uint32(f), uint32(u), min(p[0], traceMaxSkip), min(p[1], traceMaxSkip)
	p = p[2:]
	n, ok := uv()
	if !ok || n > traceMaxBlocks {
		return nil, errBadTrace
	}
	d.Entries = make([]traceEntry, 0, n)
	prev := int64(0)
	for range n {
		dl, k := binary.Varint(p)
		if k <= 0 || len(p) < k+1 {
			return nil, errBadTrace
		}
		prev += dl
		if prev < 0 {
			return nil, errBadTrace
		}
		d.Entries = append(d.Entries, traceEntry{Blk: prev, Seen: p[k]})
		p = p[k+1:]
	}
	if ver >= 3 {
		n, ok := uv()
		if !ok || n > traceMaxBlocks {
			return nil, errBadTrace
		}
		d.Recent = make([]int64, 0, n)
		prev = 0
		for range n {
			dl, k := binary.Varint(p)
			if k <= 0 {
				return nil, errBadTrace
			}
			prev += dl
			if prev < 0 {
				return nil, errBadTrace
			}
			d.Recent = append(d.Recent, prev)
			p = p[k:]
		}
	}
	if len(p) != 0 {
		return nil, errBadTrace
	}
	return d, nil
}

// mergeTrace is the trace a mount leaves. Entries: the blocks it read, in
// the order it first read them, then the inherited blocks it did not read;
// each one's Seen shifted by a mount, with this mount's bit set for a block
// it read; a block none of the last traceStableOf mounts read, or past the
// image's nb blocks, is dropped; at most traceMaxBlocks, stable blocks
// first. Its prefetch record: prefetched are the blocks this mount's
// prefetch took (nil: none ran), and a prefetch whose blocks were hardly
// read (under 1 in traceSkipBelow) makes the next mounts skip theirs.
func mergeTrace(read []int64, inh *bootTraceDoc, prefetched []int64, nb int64) bootTraceDoc {
	if inh == nil {
		inh = &bootTraceDoc{}
	}
	old := make(map[int64]uint8, len(inh.Entries))
	for _, e := range inh.Entries {
		old[e.Blk] = e.Seen
	}
	var stable, rest []traceEntry
	add := func(e traceEntry) {
		if e.Seen&(1<<traceStableOf-1) == 0 || e.Blk >= nb {
			return
		}
		if e.stable() {
			stable = append(stable, e)
		} else {
			rest = append(rest, e)
		}
	}
	isRead := make(map[int64]bool, len(read))
	for _, b := range read {
		if !isRead[b] {
			isRead[b] = true
			add(traceEntry{Blk: b, Seen: old[b]<<1 | 1})
		}
	}
	for _, e := range inh.Entries {
		if !isRead[e.Blk] {
			add(traceEntry{Blk: e.Blk, Seen: e.Seen << 1})
		}
	}
	out := bootTraceDoc{Entries: append(stable, rest...)}
	if len(out.Entries) > traceMaxBlocks {
		out.Entries = out.Entries[:traceMaxBlocks]
	}
	switch {
	case prefetched != nil:
		used := 0
		for _, b := range prefetched {
			if isRead[b] {
				used++
			}
		}
		out.Fetched, out.Used = uint32(len(prefetched)), uint32(used)
		if traceSkipBelow*used < len(prefetched) {
			out.Backoff = min(max(1, 2*inh.Backoff), traceMaxSkip)
			out.Skip = out.Backoff
		}
	case inh.Skip > 0:
		out.Fetched, out.Used = inh.Fetched, inh.Used
		out.Skip, out.Backoff = inh.Skip-1, inh.Backoff
	default:
		out.Fetched, out.Used, out.Backoff = inh.Fetched, inh.Used, inh.Backoff
	}
	return out
}

// carriedTrace is a commit a mount gave its trace, with that commit's
// recent blocks.
type carriedTrace struct {
	ref    CommitRef
	recent []int64
}

// bootTrace is a mount's recording (Mount.trace).
type bootTrace struct {
	// on: recording; set for a fresh mount, cleared once the window ends.
	on atomic.Bool
	// carry: the mount's commits carry a trace (a fresh open of a whole
	// volume, traceable); a root disk's or a sub_path mount's do not.
	carry atomic.Bool
	mu    sync.Mutex
	// start: the first base read; the window runs from it.
	start time.Time
	seen  map[int64]struct{}
	order []int64
	// inherited: the trace the mount opened with; prefetched: the blocks
	// its prefetch took (nil: none ran).
	inherited  *bootTraceDoc
	prefetched []int64
	// inheritedRecent: the opened commit's recent blocks; own: those of the
	// mount's landed commits (nil: none wrote a block yet).
	inheritedRecent, own []int64
	// cur is what the mount's commits carry: the inherited trace until the
	// window ends, the merged one after.
	cur atomic.Pointer[bootTraceDoc]
	// carried: the newest commit given a trace while the window was open,
	// and its recent blocks (nil: none). Such a commit holds the inherited
	// trace, without what this mount read and how its prefetch did, and it
	// is the commit the next mount opens: the window's end stores the
	// merged trace for it too.
	carried *carriedTrace
	// storeMu orders the mount's trace stores. Each writes the trace that
	// is current when it runs, so a carry that runs late never puts the
	// inherited trace back over the merged one.
	storeMu sync.Mutex
	// timer ends the window traceWindow after start.
	timer *time.Timer
	// stop ends the mount's prefetch (on close).
	stop context.CancelFunc
	// wg: the trace's background work (load, prefetch, writes).
	wg sync.WaitGroup
}

// traceable reports whether a mount records and prefetches a boot trace: a
// fresh open of a whole volume (a root disk or a sub_path image has none).
func traceable(spec MountSpec) bool {
	return !spec.Root && !spec.Reopen && spec.SubPath == "" && spec.Commit.ImageSha != "" && spec.Commit.CommitID != ""
}

// startBootTrace starts recording and fetches the trace of the mount's
// image into L1 in the background.
func (m *Mount) startBootTrace() {
	t := &m.trace
	t.mu.Lock()
	t.seen = map[int64]struct{}{}
	ctx, cancel := context.WithTimeout(m.d.ctx, tracePrefetchTimeout)
	t.stop = cancel
	t.mu.Unlock()
	t.carry.Store(true)
	t.on.Store(true)
	st := m.snapshotState()
	t.wg.Add(1)
	go func() {
		defer t.wg.Done()
		defer cancel()
		_ = safely(func() error { m.prefetchTrace(ctx, st); return nil })
	}()
}

// prefetchTrace loads the trace of the mounted commit (this host's copy of
// the image's trace first, else the commit's in S3) and prefetches its plan.
func (m *Mount) prefetchTrace(ctx context.Context, st mountState) {
	ref := st.MountedCommit
	first := m.firstOpen(st)
	doc, from := m.d.localTrace(ref.ImageSha), "local"
	if doc == nil && m.d.cfg.Objects != nil {
		from = "s3"
		raw, err := m.d.cfg.Objects.GetRefFile(m.d.lane(ctx, "pf/"+st.VolumeID), st.OrgID, st.VolumeID, ref, traceFile)
		if err == nil {
			doc, err = decodeTrace(raw)
		}
		if err != nil && !errors.Is(err, fs.ErrNotExist) && ctx.Err() == nil {
			log.Printf("[vold] %s boot trace of %s: %v", m.key(), ref.CommitID, err)
		}
	}
	if doc == nil {
		if first {
			m.prefetchOpen(ctx, st, "no trace", 0)
		}
		return
	}
	blks, boot := doc.plan(), 0
	if len(blks) > 0 {
		boot = min(doc.bootLen(), len(blks))
	}
	if nb := int64(len(m.ls.Load().base.Blocks)); len(blks) > 0 {
		kept, kb := blks[:0:0], 0
		for i, b := range blks {
			if b < nb {
				kept = append(kept, b)
				if i < boot {
					kb++
				}
			}
		}
		blks, boot = kept, kb
	}
	t := &m.trace
	t.mu.Lock()
	t.inheritedRecent = doc.Recent
	if t.on.Load() {
		t.inherited = doc
		if len(blks) > 0 {
			t.prefetched = blks
		}
		t.cur.CompareAndSwap(nil, doc)
	}
	t.mu.Unlock()
	// The open prefetch runs beside the plan unless the plan's boot set
	// already covers most of the image's data (prefetchOpen). A volume's
	// lineage nearly always carries a trace: its first commits' mounts read
	// the empty filesystem's metadata, so a written workspace opens with a
	// stable boot set of a few dozen blocks and its recent blocks, which are
	// all tail and skipped once the guest waits. Checking for "no stable
	// entry" missed exactly that open (a real guest's tar of a 267 MB
	// workspace, 13.8 s from S3 with the open prefetch never running).
	if doc.Skip == 0 && first {
		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			m.prefetchOpen(ctx, st, fmt.Sprintf("trace boot set %d", boot), boot)
		}()
		defer wg.Wait()
	}
	if len(blks) == 0 {
		log.Printf("[vold] %s boot trace (%s, %d blocks): nothing stable to prefetch (skip %d)", m.key(), from, len(doc.Entries), doc.Skip)
		return
	}
	ev0 := m.d.l1.Evictions.Load()
	res, err := m.d.Prewarm(ctx, PrewarmReq{OrgID: st.OrgID, VolumeID: st.VolumeID, Commit: ref, L2: st.Policy.L2,
		Format: st.Policy.Format, MaxBytes: traceBudget, Blocks: blks, BootBlocks: boot})
	if res.Joined {
		return
	}
	log.Printf("[vold] %s boot trace (%s, %d blocks, %d planned, last %d/%d used): %d local, %d fetched (%d MiB) in %d ms, %d failed, %d skipped, l1 evictions %d, err=%v",
		m.key(), from, len(doc.Entries), len(blks), doc.Used, doc.Fetched, res.Local, res.Fetched, res.FetchedBytes>>20, res.ElapsedMs, res.Failed, res.Skipped,
		m.d.l1.Evictions.Load()-ev0, err)
}

// openWholeBlocks: an open prefetch takes its image's file data when that is
// at most this many blocks (1 GiB), and only its metadata and directories
// when it is more.
var openWholeBlocks = traceRecentFirst

// firstOpen reports whether this is the first open of the image on this
// host, as far as the cache can tell: the image's block 0 (its superblock)
// is read by every mount, so it is in L1 from the first open on, and from
// the commit that wrote it on the host that wrote it. Mounts that reopen
// the same image every half hour and read a few local blocks stop here. It
// must be asked before anything fetches block 0.
func (m *Mount) firstOpen(st mountState) bool {
	base := m.ls.Load().base
	return len(base.Blocks) == 0 || base.Blocks[0].IsZero() || !m.d.l1.Has(st.OrgID, base.Blocks[0].String())
}

// prefetchOpen is the prefetch of the first open of a format 2 image on a
// host, beside its boot trace's plan (or alone, with no trace). covered is
// the plan's boot set. Without it the first walk of a volume faults its
// blocks in one store round trip at a time, wherever the filesystem spread
// its files: a lineage's trace mostly holds the empty filesystem's metadata
// and the writer's recent blocks, which are fetched only while no read
// waits. An empty filesystem fetches nothing.
//
// On open it fetches what any walk reads: the ext4 metadata and the
// directory blocks, at most openMetaBlocks (prewarm.go), in the trace
// prefetch's lane with a quarter of the host's batch memory. The file data
// costs nothing until the guest walks (openwatch.go), and only when it is
// at most openWholeBlocks and the plan's boot set covers less than half of
// it: from the third open the trace knows the walk. A phase whose first
// blocks the regional cache mostly holds reads through it, any other S3 in
// batches, and every open prefetch of the host shares openRateBlocks. Every
// block goes through the same verified, single-flight L1 path as a guest
// read. What it fetches is not recorded as the trace's prefetch: the trace
// keeps learning what the guest reads. A mount whose policy prewarms
// already fetches all of this.
func (m *Mount) prefetchOpen(ctx context.Context, st mountState, why string, covered int) {
	if st.Policy.Format != FormatChunked || st.Policy.Prewarm || ctx.Err() != nil {
		return
	}
	ev0 := m.d.l1.Evictions.Load()
	res, err := m.d.Prewarm(ctx, PrewarmReq{OrgID: st.OrgID, VolumeID: st.VolumeID, Commit: st.MountedCommit, L2: st.Policy.L2,
		Format: st.Policy.Format, MaxBytes: traceBudget, Open: true, Covered: covered})
	if res.Whole {
		go m.watchOpenData(st, res.Data)
	}
	if res.Empty {
		log.Printf("[vold] %s open prefetch (%s): empty filesystem, nothing fetched", m.key(), why)
		return
	}
	if res.Joined {
		return
	}
	log.Printf("[vold] %s open prefetch (%s): %d blocks (%d metadata, %d directory), %d local, %d fetched (%d MiB) in %d ms (metadata in %d ms, directories in %d ms), %d failed, %d skipped, data %v, l1 evictions %d, err=%v",
		m.key(), why, res.Blocks, res.MetaBlocks, res.DirBlocks, res.Local, res.Fetched, res.FetchedBytes>>20, res.ElapsedMs, res.MetaMs, res.DirMs,
		res.Failed, res.Skipped, res.Whole, m.d.l1.Evictions.Load()-ev0, err)
}

// noteTrace records a base read of image block blk. It runs in the guest's
// read path: a set and a slice under one mutex, nothing more.
func (m *Mount) noteTrace(blk int64) {
	t := &m.trace
	if !t.on.Load() {
		return
	}
	t.mu.Lock()
	if !t.on.Load() {
		t.mu.Unlock()
		return
	}
	if t.start.IsZero() {
		t.start = time.Now()
		t.timer = time.AfterFunc(traceWindow, m.endTrace)
	}
	if _, ok := t.seen[blk]; !ok {
		t.seen[blk] = struct{}{}
		t.order = append(t.order, blk)
	}
	full := len(t.order) >= traceMaxBlocks
	t.mu.Unlock()
	if full {
		m.endTrace()
	}
}

// endTrace ends the recording window (once) and stores, in the background,
// what it recorded for the image the mount opened at and for the newest
// commit the mount made while it recorded.
func (m *Mount) endTrace() {
	t := &m.trace
	t.mu.Lock()
	if !t.on.Swap(false) {
		t.mu.Unlock()
		return
	}
	if t.timer != nil {
		t.timer.Stop()
	}
	read := t.order
	t.order, t.seen = nil, nil
	carried := t.carried
	t.carried = nil
	var merged bootTraceDoc
	// A prefetch that ran but saw no read still records that it went unused.
	record := len(read) > 0 || len(t.prefetched) > 0
	if record {
		merged = mergeTrace(read, t.inherited, t.prefetched, int64(len(m.ls.Load().base.Blocks)))
		merged.Recent = t.inheritedRecent
		t.cur.Store(&merged)
		t.wg.Add(1)
	}
	t.mu.Unlock()
	if !record {
		return
	}
	go func() {
		defer t.wg.Done()
		st := m.snapshotState()
		stable := 0
		for _, e := range merged.Entries {
			if e.stable() {
				stable++
			}
		}
		log.Printf("[vold] %s boot trace recorded: %d blocks read, %d kept (%d stable); prefetch used %d/%d, skip %d",
			m.key(), len(read), len(merged.Entries), stable, merged.Used, merged.Fetched, merged.Skip)
		t.storeMu.Lock()
		defer t.storeMu.Unlock()
		m.storeTrace(st, st.MountedCommit, merged)
		// The mount's own commits made during the window (a writable
		// mount's first writes, the filesystem's own among them) carried
		// the inherited trace: the next mount opens the newest of them, and
		// without this it would repeat a prefetch this one found unused.
		if carried != nil && carried.ref.CommitID != st.MountedCommit.CommitID {
			own := merged
			own.Recent = carried.recent
			m.storeTrace(st, carried.ref, own)
		}
	}()
}

// closeTrace ends the window and the prefetch of a closing mount.
func (m *Mount) closeTrace() {
	m.endTrace()
	m.trace.mu.Lock()
	stop := m.trace.stop
	m.trace.mu.Unlock()
	if stop != nil {
		stop()
	}
}

// carryTrace gives a commit of the mount the mount's trace with recent as
// its recent blocks, in the background. It is called while the commit's
// blocks upload: a commit that never lands leaves a hint nothing reads. A
// commit made while the window is open is noted, so that the window's end
// gives it the merged trace.
func (m *Mount) carryTrace(ref CommitRef, recent []int64) {
	t := &m.trace
	if !t.carry.Load() || ref.CommitID == "" {
		return
	}
	t.mu.Lock()
	if t.on.Load() {
		t.carried = &carriedTrace{ref: ref, recent: recent}
	}
	t.wg.Add(1)
	t.mu.Unlock()
	go func() {
		defer t.wg.Done()
		t.storeMu.Lock()
		defer t.storeMu.Unlock()
		var doc bootTraceDoc
		if p := t.cur.Load(); p != nil {
			doc = *p
		}
		doc.Recent = recent
		if len(doc.Entries) == 0 && len(doc.Recent) == 0 {
			return
		}
		m.storeTrace(m.snapshotState(), ref, doc)
	}()
}

// recentAfter is the recent blocks of a commit that wrote dirty and made
// img: its own non-zero blocks in ascending order, then those of the
// mount's earlier commits, then the list the mount opened with, each once,
// at most traceMaxBlocks, none past img's end. A reader that writes a little
// (a log, the filesystem's own updates) keeps what its writer wrote behind
// its own writes.
func (m *Mount) recentAfter(img *ImageMap, dirty []int64) []int64 {
	t := &m.trace
	t.mu.Lock()
	own, inherited := t.own, t.inheritedRecent
	t.mu.Unlock()
	nb := int64(len(img.Blocks))
	out := make([]int64, 0, min(traceMaxBlocks, len(dirty)+len(own)+len(inherited)))
	seen := make(map[int64]bool, cap(out))
	for _, l := range [][]int64{dirty, own, inherited} {
		for _, b := range l {
			if len(out) == traceMaxBlocks {
				return out
			}
			if b >= 0 && b < nb && !seen[b] && !img.Blocks[b].IsZero() {
				seen[b] = true
				out = append(out, b)
			}
		}
	}
	return out
}

// noteRecent records a landed commit's recent blocks as the mount's own.
func (m *Mount) noteRecent(img *ImageMap, dirty []int64) {
	r := m.recentAfter(img, dirty)
	m.trace.mu.Lock()
	m.trace.own = r
	m.trace.mu.Unlock()
}

// storeTrace writes es as ref's trace: beside the image on this host and in
// the commit's directory. Either failing costs a later mount its prefetch,
// nothing else.
func (m *Mount) storeTrace(st mountState, ref CommitRef, doc bootTraceDoc) {
	body := encodeTrace(doc)
	m.d.putLocalTrace(ref.ImageSha, body)
	if m.d.cfg.Objects == nil {
		return
	}
	ctx, cancel := context.WithTimeout(m.d.lane(m.d.ctx, "pf/"+st.VolumeID), 30*time.Second)
	defer cancel()
	if err := m.d.cfg.Objects.PutCommitFile(ctx, st.OrgID, st.VolumeID, ref.CommitID, traceFile, body); err != nil && ctx.Err() == nil {
		log.Printf("[vold] %s boot trace of %s: %v", m.key(), ref.CommitID, err)
	}
}

func (d *Daemon) traceDir() string { return filepath.Join(d.cfg.DataDir, "traces") }

// localTrace is this host's trace of image sha (nil: none, or unreadable).
func (d *Daemon) localTrace(sha string) *bootTraceDoc {
	if validSha(sha) != nil {
		return nil
	}
	b, err := os.ReadFile(filepath.Join(d.traceDir(), sha))
	if err != nil {
		return nil
	}
	doc, err := decodeTrace(b)
	if err != nil {
		return nil
	}
	return doc
}

// putLocalTrace keeps body as image sha's trace on this host, and the
// newest traceLocalKeep traces.
func (d *Daemon) putLocalTrace(sha string, body []byte) {
	if validSha(sha) != nil {
		return
	}
	dir := d.traceDir()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return
	}
	tmp := filepath.Join(dir, "."+sha+".tmp")
	if err := os.WriteFile(tmp, body, 0o600); err != nil {
		_ = os.Remove(tmp)
		return
	}
	if err := os.Rename(tmp, filepath.Join(dir, sha)); err != nil {
		_ = os.Remove(tmp)
		return
	}
	ents, err := os.ReadDir(dir)
	if err != nil || len(ents) <= traceLocalKeep {
		return
	}
	type aged struct {
		name string
		mod  time.Time
	}
	var all []aged
	for _, e := range ents {
		if info, err := e.Info(); err == nil {
			all = append(all, aged{e.Name(), info.ModTime()})
		}
	}
	sort.Slice(all, func(i, j int) bool { return all[i].mod.After(all[j].mod) })
	for _, a := range all[min(traceLocalKeep, len(all)):] {
		_ = os.Remove(filepath.Join(dir, a.name))
	}
}
