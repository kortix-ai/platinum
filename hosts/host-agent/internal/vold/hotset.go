//go:build linux

package vold

// Hot set replay. A fork of a large disk boots into the same setup every
// time: the container runtime opens its bolt databases, walks its layer
// metadata and reads its build state, a few hundred scattered blocks of file
// data, one at a time. On a host whose block cache (L1) has been churned by
// other large volumes each of those is a store round trip, and the reads are
// mostly serial, so setup runs at one round trip per block. The ext4
// metadata prefetch (metaprefetch.go) does not see them: they are data.
//
// So a mount records the base blocks its guest touches first: every base
// block the guest reads (served from L1 or not) in the order of its first
// read, during the first hotWindow after open, up to hotMaxBlocks. When the
// window ends (or the mount closes first), the list goes to the store as a
// small object keyed by the base image's sha (HotLists), and to a local
// copy. Every fork of the same commit shares that image sha, so the next
// fork's open finds the list and fetches those blocks into L1 in recorded
// order, hotParallel at a time, while the guest boots. Its first reads then
// find them local.
//
// The list moves forward with the lineage: a mount that recorded (or
// replayed) one writes it again under the image of its last commit (at the
// close, or at most every hotForwardEvery), so a later mount of that commit
// finds it too. A recording that adds little to the list the mount replayed
// is not written again.
//
// It is only a hint. Entries are (block number, content sha); the replay
// fetches whatever the mount's base holds at that block now, by content sha,
// through the same single-flight L1 path the guest's reads use. A wrong or
// stale list costs fetches, never a wrong byte. Bounds:
//   - the open never waits for it, nor does any guest read;
//   - a lane of its own ("ra/hot/<mount>"), never the demand lanes, and at
//     most hotSlots fetches on the host at once; while a commit uploads only
//     a few workers per mount keep going;
//   - blocks already in L1, or entirely written over in the mount's
//     overlays, are skipped; at most an eighth of L1 per replay, and it stops
//     when the cache stops admitting blocks or the mount closes;
//   - hosts that do not know the object never read it (rolling deploys).

import (
	"context"
	"encoding/binary"
	"errors"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
)

// HotLists is implemented by an ObjectStore that keeps hot lists: small
// objects keyed by (org, image sha). A store without it records and replays
// through the local copy only.
type HotLists interface {
	PutHotList(ctx context.Context, org, imageSha string, body []byte) error
	GetHotList(ctx context.Context, org, imageSha string) ([]byte, error)
}

var (
	// hotWindow is how long after open a mount records its guest's first
	// reads; 0 turns recording and replay off.
	hotWindow = envSeconds("VOLD_HOTSET_WINDOW_S", 60*time.Second)
	// hotMaxBlocks caps a list (and so a replay: 1 MiB each).
	hotMaxBlocks = int(envInt("VOLD_HOTSET_MAX_BLOCKS", 1024))
	// hotParallel is how many blocks one replay fetches at a time.
	hotParallel = int(envInt("VOLD_HOTSET_PARALLEL", 32))
	// hotSlots bounds the replay fetches in flight on the host.
	hotSlots = make(chan struct{}, envInt("VOLD_HOTSET_SLOTS", 64))
)

const (
	// hotMinBlocks: a shorter recording is not worth an object.
	hotMinBlocks = 8
	// hotCommitWorkers keep fetching while a commit uploads.
	hotCommitWorkers = 4
	// hotForwardEvery spaces the lists an open mount writes under its
	// commits (its close always writes one).
	hotForwardEvery = 10 * time.Minute
	// hotReplayTimeout bounds one replay.
	hotReplayTimeout = 5 * time.Minute
	hotMagic         = "PTHOT1\n"
)

func envSeconds(name string, def time.Duration) time.Duration {
	if v, err := strconv.ParseInt(os.Getenv(name), 10, 64); err == nil && v >= 0 {
		return time.Duration(v) * time.Second
	}
	return def
}

// hotEntry is one first-touched base block.
type hotEntry struct {
	Blk int64
	Sha Sha
}

func encodeHotList(list []hotEntry) []byte {
	b := make([]byte, 0, len(hotMagic)+binary.MaxVarintLen64+len(list)*(binary.MaxVarintLen64+32))
	b = append(b, hotMagic...)
	b = binary.AppendUvarint(b, uint64(len(list)))
	for _, e := range list {
		b = binary.AppendUvarint(b, uint64(e.Blk))
		b = append(b, e.Sha[:]...)
	}
	return b
}

// decodeHotList parses a list. It came from the store: every count and
// block number is bounded before it is used.
func decodeHotList(b []byte) ([]hotEntry, error) {
	if len(b) < len(hotMagic) || string(b[:len(hotMagic)]) != hotMagic {
		return nil, errors.New("hot list: bad magic")
	}
	b = b[len(hotMagic):]
	n, k := binary.Uvarint(b)
	if k <= 0 || n > uint64(4*max(hotMaxBlocks, 1024)) {
		return nil, errors.New("hot list: bad count")
	}
	b = b[k:]
	out := make([]hotEntry, 0, n)
	for i := uint64(0); i < n; i++ {
		blk, k := binary.Uvarint(b)
		if k <= 0 || blk > 1<<40 || len(b) < k+32 {
			return nil, errors.New("hot list: truncated")
		}
		var e hotEntry
		e.Blk = int64(blk)
		copy(e.Sha[:], b[k:k+32])
		b = b[k+32:]
		out = append(out, e)
	}
	return out, nil
}

// hotState is a mount's part (Mount.hot).
type hotState struct {
	rec atomic.Bool // recording
	mu  sync.Mutex
	// under mu:
	baseSha string // the image the recording started on
	seen    map[int64]struct{}
	list    []hotEntry
	timer   *time.Timer
	// final: the list this mount carries forward (recorded, or replayed
	// and not improved on); nil until the recording ended.
	final     []hotEntry
	forwarded map[string]bool // image shas it wrote a list under
	lastFwd   time.Time
	// replayed: the list the open replayed (nil: none).
	replayed atomic.Pointer[[]hotEntry]
	// replayDone is closed when the replay (or the look for a list) ends.
	replayDone chan struct{}
	// replay counters, for the log and tests.
	fetched, local, skipped atomic.Int64
}

// startHot begins recording and the replay of a mount a guest boots on.
func (m *Mount) startHot() {
	m.hot.replayDone = make(chan struct{})
	if hotWindow <= 0 || m.d.ctx.Err() != nil {
		close(m.hot.replayDone)
		return
	}
	base := m.BaseRef().ImageSha
	if validSha(base) != nil {
		close(m.hot.replayDone)
		return
	}
	h := &m.hot
	h.mu.Lock()
	h.baseSha, h.seen, h.list = base, map[int64]struct{}{}, nil
	h.timer = time.AfterFunc(hotWindow, m.finishHot)
	h.mu.Unlock()
	h.rec.Store(true)
	m.d.hotWG.Add(1)
	go func() {
		defer m.d.hotWG.Done()
		defer close(h.replayDone)
		_ = safely(func() error { m.replayHot(base); return nil })
	}()
}

// noteHot records a guest read of base block blk.
func (m *Mount) noteHot(blk int64, sha Sha) {
	h := &m.hot
	if !h.rec.Load() {
		return
	}
	h.mu.Lock()
	if _, ok := h.seen[blk]; ok || h.seen == nil {
		h.mu.Unlock()
		return
	}
	h.seen[blk] = struct{}{}
	h.list = append(h.list, hotEntry{Blk: blk, Sha: sha})
	full := len(h.list) >= hotMaxBlocks
	h.mu.Unlock()
	if full {
		go m.finishHot()
	}
}

// finishHot ends the recording and writes the list under the base image
// unless the list replayed at open already says as much.
func (m *Mount) finishHot() {
	h := &m.hot
	if !h.rec.CompareAndSwap(true, false) {
		return
	}
	h.mu.Lock()
	if h.timer != nil {
		h.timer.Stop()
	}
	list, base := h.list, h.baseSha
	h.list, h.seen = nil, nil
	var prev []hotEntry
	if p := h.replayed.Load(); p != nil {
		prev = *p
	}
	final, novel := mergeHot(list, prev)
	h.final, h.lastFwd = final, time.Now()
	if h.forwarded == nil {
		h.forwarded = map[string]bool{}
	}
	write := len(list) >= hotMinBlocks && (prev == nil || novel*4 > len(list))
	if write {
		h.forwarded[base] = true
	} else if prev != nil {
		h.forwarded[base] = true // already there
	}
	h.mu.Unlock()
	if write {
		log.Printf("[vold] %s hot set: %d blocks first read (%d not in the list replayed), saved for image %.12s", m.key(), len(list), novel, base)
		m.d.saveHotAsync(m.org(), base, final)
	}
}

// mergeHot is list followed by the entries of prev it does not hold (by
// block), capped, and how many blocks of list prev lacked.
func mergeHot(list, prev []hotEntry) ([]hotEntry, int) {
	in := make(map[int64]bool, len(prev))
	for _, e := range prev {
		in[e.Blk] = true
	}
	novel := 0
	have := make(map[int64]bool, len(list))
	out := make([]hotEntry, 0, min(len(list)+len(prev), hotMaxBlocks))
	for _, e := range list {
		if !in[e.Blk] {
			novel++
		}
		have[e.Blk] = true
		out = append(out, e)
	}
	for _, e := range prev {
		if len(out) >= hotMaxBlocks {
			break
		}
		if !have[e.Blk] {
			have[e.Blk] = true
			out = append(out, e)
		}
	}
	if len(out) > hotMaxBlocks {
		out = out[:hotMaxBlocks]
	}
	return out, novel
}

// hotCommitted carries the mount's list forward to the image a commit of it
// just landed: at the close, or at most every hotForwardEvery.
func (m *Mount) hotCommitted(imageSha string) {
	h := &m.hot
	if validSha(imageSha) != nil {
		return
	}
	h.mu.Lock()
	if h.final == nil || len(h.final) < hotMinBlocks || h.forwarded[imageSha] ||
		(!m.closed.Load() && time.Since(h.lastFwd) < hotForwardEvery) {
		h.mu.Unlock()
		return
	}
	h.forwarded[imageSha], h.lastFwd = true, time.Now()
	final := h.final
	h.mu.Unlock()
	m.d.saveHotAsync(m.org(), imageSha, final)
}

// hotPath is the local copy of an image's list.
func (d *Daemon) hotPath(org, imageSha string) string {
	return filepath.Join(d.cfg.DataDir, "hot", org, imageSha)
}

func (d *Daemon) saveHotAsync(org, imageSha string, list []hotEntry) {
	if validID(org) != nil || validSha(imageSha) != nil || d.ctx.Err() != nil {
		return
	}
	body := encodeHotList(list)
	d.hotWG.Add(1)
	go func() {
		defer d.hotWG.Done()
		p := d.hotPath(org, imageSha)
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err == nil {
			_ = writeFile(p, body)
		}
		hs, ok := d.cfg.Objects.(HotLists)
		if !ok {
			return
		}
		ctx, cancel := context.WithTimeout(d.ctx, 30*time.Second)
		defer cancel()
		if err := hs.PutHotList(d.lane(ctx, "hot"), org, imageSha, body); err != nil && ctx.Err() == nil {
			log.Printf("[vold] hot set of image %.12s: store: %v", imageSha, err)
		}
	}()
}

// loadHot finds an image's list: the local copy, else the store's (kept
// locally then). nil: none.
func (d *Daemon) loadHot(ctx context.Context, org, imageSha string) []hotEntry {
	if validID(org) != nil || validSha(imageSha) != nil {
		return nil
	}
	p := d.hotPath(org, imageSha)
	if b, err := os.ReadFile(p); err == nil {
		if l, err := decodeHotList(b); err == nil {
			return l
		}
	}
	hs, ok := d.cfg.Objects.(HotLists)
	if !ok {
		return nil
	}
	b, err := hs.GetHotList(d.lane(ctx, "hot"), org, imageSha)
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) && ctx.Err() == nil {
			log.Printf("[vold] hot set of image %.12s: %v", imageSha, err)
		}
		return nil
	}
	l, err := decodeHotList(b)
	if err != nil {
		log.Printf("[vold] hot set of image %.12s: %v", imageSha, err)
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err == nil {
		_ = writeFile(p, b)
	}
	return l
}

// shadowed reports whether every unit of block blk is held by an overlay,
// so its base content is never read.
func (ls *layerSet) shadowed(blk int64) bool {
	if !ls.blockTouched(blk) {
		return false
	}
	for u := blk * unitsPerBlock; u < (blk+1)*unitsPerBlock; u++ {
		if s := ls.unitSource(u, false); s.ep == nil && !s.zero {
			return false
		}
	}
	return true
}

// replayHot fetches the blocks of base's list into L1, in list order.
func (m *Mount) replayHot(baseSha string) {
	d, h := m.d, &m.hot
	ctx, cancel := context.WithTimeout(d.ctx, hotReplayTimeout)
	defer cancel()
	start := time.Now()
	list := d.loadHot(ctx, m.org(), baseSha)
	if len(list) == 0 {
		return
	}
	h.replayed.Store(&list)
	org, useL2 := m.org(), m.st.Policy.L2
	lctx := d.format(d.lane(ctx, "ra/hot/"+m.key()), m.st.Policy.Format)
	budget := int64(len(list))
	if mx := d.l1.Max(); mx > 0 {
		budget = min(budget, max(1, mx/8/BlockSize))
	}
	var (
		next, taken atomic.Int64
		seenMu      sync.Mutex
		seen        = make(map[Sha]bool, len(list))
		stop        atomic.Bool
		wg          sync.WaitGroup
	)
	stopped := func() bool {
		return stop.Load() || ctx.Err() != nil || m.closed.Load()
	}
	worker := func(w int) {
		defer wg.Done()
		for !stopped() {
			i := next.Add(1) - 1
			if i >= int64(len(list)) {
				return
			}
			e := list[i]
			ls := m.ls.Load()
			if e.Blk < 0 || e.Blk >= int64(len(ls.base.Blocks)) {
				h.skipped.Add(1)
				continue
			}
			sha := ls.base.Blocks[e.Blk]
			if sha.IsZero() || ls.shadowed(e.Blk) {
				h.skipped.Add(1)
				continue
			}
			seenMu.Lock()
			dup := seen[sha]
			seen[sha] = true
			seenMu.Unlock()
			if dup {
				continue
			}
			hs := sha.String()
			if d.l1.Has(org, hs) {
				h.local.Add(1)
				continue
			}
			if !d.l1.admits() || taken.Add(1) > budget {
				stop.Store(true)
				return
			}
			// While a commit uploads, only the first few workers go on.
			for w >= hotCommitWorkers && d.commitUploads.Load() > 0 && !stopped() {
				time.Sleep(10 * time.Millisecond)
			}
			select {
			case hotSlots <- struct{}{}:
			case <-ctx.Done():
				return
			}
			_, err := d.l1.Ensure(lctx, org, hs, func(c context.Context) ([]byte, error) {
				b, err := d.fetch(c, org, hs, useL2)
				if err != nil && !useL2 && errors.Is(err, fs.ErrNotExist) && d.l2.c != nil {
					// A fast-acked block is on the L2 before it is in S3.
					return d.l2.get(c, org, hs)
				}
				return b, err
			})
			<-hotSlots
			if err == nil {
				h.fetched.Add(1)
			}
		}
	}
	for w := 0; w < min(max(1, hotParallel), len(list)); w++ {
		wg.Add(1)
		go func(w int) { _ = safely(func() error { worker(w); return nil }) }(w)
	}
	wg.Wait()
	log.Printf("[vold] %s hot set of image %.12s: %d blocks listed, %d fetched, %d already local, %d skipped in %d ms",
		m.key(), baseSha, len(list), h.fetched.Load(), h.local.Load(), h.skipped.Load(), time.Since(start).Milliseconds())
}
