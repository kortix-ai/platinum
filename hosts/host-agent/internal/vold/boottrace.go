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
// trace the mount inherited (entries the guest did not read again age, and
// go after traceMaxAge mounts) and written once: beside the image in the
// host's data dir, and as boottrace.bin in the commit's directory in S3.
// Each later commit of the mount gets a copy, so a lineage keeps it, and the
// control plane copies it with image.json when it forks or restores.
//
// Prefetch: the trace runs through the prewarm (prewarm.go) with only its
// blocks, in trace order, in a lane of its own ("pf/<volume>") that is not a
// demand lane, so the store's slots kept for guest reads stay free. It is
// bounded by traceBudget and the prewarm's own bounds (VOLD_PREWARM_PARALLEL
// workers, a quarter of the cache, none once the cache refuses blocks), by
// traceSlots traces at once on the host, and past traceUploadWorkers of its
// workers it waits while a commit uploads. It stops when the mount closes.

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"io/fs"
	"log"
	"os"
	"path/filepath"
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
	traceVersion = 1
	// traceMaxBlocks bounds a trace (and so its prefetch: 4 GiB).
	traceMaxBlocks = 4096
	// traceMaxAge: an entry the guest did not read during this many
	// recorded mounts in a row is dropped.
	traceMaxAge = 3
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

// traceEntry is one block of a trace: an image block index, and how many
// recorded mounts in a row have not read it.
type traceEntry struct {
	Blk int64
	Age uint8
}

// encodeTrace: magic, version, the entry count, then per entry the
// zig-zag varint delta from the previous block and its age, then a CRC-32
// of everything before it.
func encodeTrace(es []traceEntry) []byte {
	b := make([]byte, 0, 16+len(es)*4)
	b = append(b, traceMagic...)
	b = append(b, traceVersion)
	b = binary.AppendUvarint(b, uint64(len(es)))
	prev := int64(0)
	for _, e := range es {
		b = binary.AppendVarint(b, e.Blk-prev)
		b = append(b, e.Age)
		prev = e.Blk
	}
	return binary.LittleEndian.AppendUint32(b, crc32.ChecksumIEEE(b))
}

var errBadTrace = errors.New("vold: malformed boot trace")

// decodeTrace parses an encoded trace. It refuses anything torn, of another
// version, or longer than traceMaxBlocks; block numbers are not checked
// against an image here (the prefetch skips those past its end).
func decodeTrace(b []byte) ([]traceEntry, error) {
	if len(b) < len(traceMagic)+1+1+4 || string(b[:len(traceMagic)]) != traceMagic {
		return nil, errBadTrace
	}
	body, sum := b[:len(b)-4], binary.LittleEndian.Uint32(b[len(b)-4:])
	if crc32.ChecksumIEEE(body) != sum {
		return nil, errBadTrace
	}
	if body[len(traceMagic)] != traceVersion {
		return nil, fmt.Errorf("vold: boot trace version %d", body[len(traceMagic)])
	}
	p := body[len(traceMagic)+1:]
	n, k := binary.Uvarint(p)
	if k <= 0 || n > traceMaxBlocks {
		return nil, errBadTrace
	}
	p = p[k:]
	es := make([]traceEntry, 0, n)
	prev := int64(0)
	for range n {
		d, k := binary.Varint(p)
		if k <= 0 || len(p) < k+1 {
			return nil, errBadTrace
		}
		prev += d
		if prev < 0 {
			return nil, errBadTrace
		}
		es = append(es, traceEntry{Blk: prev, Age: p[k]})
		p = p[k+1:]
	}
	if len(p) != 0 {
		return nil, errBadTrace
	}
	return es, nil
}

// mergeTrace is the trace a mount leaves: the blocks it read, in the order
// it first read them, then the inherited blocks it did not read, one mount
// older, while younger than traceMaxAge; at most traceMaxBlocks.
func mergeTrace(read []int64, inherited []traceEntry) []traceEntry {
	out := make([]traceEntry, 0, min(traceMaxBlocks, len(read)+len(inherited)))
	seen := make(map[int64]bool, len(read))
	for _, b := range read {
		if len(out) == traceMaxBlocks {
			return out
		}
		if !seen[b] {
			seen[b] = true
			out = append(out, traceEntry{Blk: b})
		}
	}
	for _, e := range inherited {
		if len(out) == traceMaxBlocks {
			break
		}
		if seen[e.Blk] || e.Age+1 >= traceMaxAge {
			continue
		}
		seen[e.Blk] = true
		out = append(out, traceEntry{Blk: e.Blk, Age: e.Age + 1})
	}
	return out
}

// bootTrace is a mount's recording (Mount.trace).
type bootTrace struct {
	// on: recording; set for a fresh mount, cleared once the window ends.
	on atomic.Bool
	mu sync.Mutex
	// start: the first base read; the window runs from it.
	start time.Time
	seen  map[int64]struct{}
	order []int64
	// inherited: the trace the mount opened with.
	inherited []traceEntry
	// cur is what the mount's commits carry: the inherited trace until the
	// window ends, the merged one after.
	cur atomic.Pointer[[]traceEntry]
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
// the image's trace first, else the commit's in S3) and prefetches it.
func (m *Mount) prefetchTrace(ctx context.Context, st mountState) {
	ref := st.MountedCommit
	es, from := m.d.localTrace(ref.ImageSha), "local"
	if es == nil && m.d.cfg.Objects != nil {
		from = "s3"
		raw, err := m.d.cfg.Objects.GetRefFile(m.d.lane(ctx, "pf/"+st.VolumeID), st.OrgID, st.VolumeID, ref, traceFile)
		if err == nil {
			es, err = decodeTrace(raw)
		}
		if err != nil && !errors.Is(err, fs.ErrNotExist) && ctx.Err() == nil {
			log.Printf("[vold] %s boot trace of %s: %v", m.key(), ref.CommitID, err)
		}
	}
	if len(es) == 0 {
		return
	}
	t := &m.trace
	t.mu.Lock()
	if t.on.Load() {
		t.inherited = es
		t.cur.CompareAndSwap(nil, &es)
	}
	t.mu.Unlock()
	blks := make([]int64, len(es))
	for i, e := range es {
		blks[i] = e.Blk
	}
	res, err := m.d.Prewarm(ctx, PrewarmReq{OrgID: st.OrgID, VolumeID: st.VolumeID, Commit: ref, L2: st.Policy.L2,
		Format: st.Policy.Format, MaxBytes: traceBudget, Blocks: blks})
	if res.Joined {
		return
	}
	log.Printf("[vold] %s boot trace (%s, %d blocks): %d distinct, %d local, %d fetched (%d MiB) in %d ms, %d failed, %d skipped, err=%v",
		m.key(), from, len(es), res.Blocks, res.Local, res.Fetched, res.FetchedBytes>>20, res.ElapsedMs, res.Failed, res.Skipped, err)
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
// what it recorded for the image the mount opened at.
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
	var merged []traceEntry
	if len(read) > 0 {
		// An inherited block past this image's end is dropped, not aged.
		nb := int64(len(m.ls.Load().base.Blocks))
		inh := make([]traceEntry, 0, len(t.inherited))
		for _, e := range t.inherited {
			if e.Blk < nb {
				inh = append(inh, e)
			}
		}
		merged = mergeTrace(read, inh)
		t.cur.Store(&merged)
		t.wg.Add(1)
	}
	t.mu.Unlock()
	if len(read) == 0 {
		return
	}
	go func() {
		defer t.wg.Done()
		st := m.snapshotState()
		log.Printf("[vold] %s boot trace recorded: %d blocks read, %d kept", m.key(), len(read), len(merged))
		m.storeTrace(st, st.MountedCommit, merged)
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

// carryTrace gives a commit the mount just landed the mount's trace, in the
// background.
func (m *Mount) carryTrace(ref CommitRef) {
	p := m.trace.cur.Load()
	if p == nil || len(*p) == 0 || ref.CommitID == "" {
		return
	}
	m.trace.wg.Add(1)
	go func() {
		defer m.trace.wg.Done()
		m.storeTrace(m.snapshotState(), ref, *p)
	}()
}

// storeTrace writes es as ref's trace: beside the image on this host and in
// the commit's directory. Either failing costs a later mount its prefetch,
// nothing else.
func (m *Mount) storeTrace(st mountState, ref CommitRef, es []traceEntry) {
	body := encodeTrace(es)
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
func (d *Daemon) localTrace(sha string) []traceEntry {
	if validSha(sha) != nil {
		return nil
	}
	b, err := os.ReadFile(filepath.Join(d.traceDir(), sha))
	if err != nil {
		return nil
	}
	es, err := decodeTrace(b)
	if err != nil {
		return nil
	}
	return es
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
