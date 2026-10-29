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
// block the guest reads (served from L1 or not; commits and helper views
// reading the same base are not the guest and are not recorded), in the
// order of its first read, during the first hotWindow after open, up to
// hotMaxBlocks. When the window ends (or the mount closes first), the list
// goes to the store as a small object keyed by the base image's sha
// (HotLists). Every fork of the same commit shares that image sha, so the
// next fork's open finds the list and fetches those blocks into L1 in
// recorded order, hotParallel at a time, while the guest boots. Its first
// reads then find them local.
//
// The list moves forward with the lineage once, at the close: a mount that
// recorded writes its list again under the image of the commit it closed on
// (and of any commit its closed overlays land later), so a fork of that
// commit finds it too. An open mount never writes more than its one
// recording. A list is what one guest read, never a union of boots: a mount
// that replayed a list writes its own recording in its place when it read
// much the list lacked, skipped much of the list, or the list is old. The
// control plane's sweep deletes lists older than a week (vol/gc.ts), so a
// list in use is rewritten every hotRefreshAge by the mounts replaying it.
//
// It is only a hint. Entries are (block number, content sha); the replay
// fetches whatever the mount's base holds at that block now, by content sha,
// through the same single-flight L1 path the guest's reads use. A wrong or
// stale list costs fetches, never a wrong byte. Bounds:
//   - the open never waits for it, nor does any guest read: a guest read
//     that finds the replay fetching its block waits hintJoinGrace for it,
//     then fetches in its own demand lane (l1.go Ensure);
//   - a lane of its own ("ra/hot/<mount>"), never the demand lanes, and at
//     most hotSlots fetches on the host at once; while this mount's own
//     commit uploads only a few of its workers go on (other mounts' commits
//     share the store with it round-robin by lane);
//   - blocks already in L1, or entirely written over in the mount's
//     overlays, are skipped; the replays running on a host together admit at
//     most an eighth of L1, and one stops when the cache stops admitting
//     blocks or the mount closes;
//   - hosts that do not know the object never read it (rolling deploys).

import (
	"context"
	"encoding/binary"
	"errors"
	"io/fs"
	"log"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
)

// HotLists is implemented by an ObjectStore that keeps hot lists: small
// objects keyed by (org, image sha). Without it there is no recording and
// no replay.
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
	// hotCommitWorkers keep fetching while the mount's own commit uploads.
	hotCommitWorkers = 4
	// hotRefreshAge: a replayed list older than this is rewritten by the
	// mount's recording, so the sweep's week-old cutoff spares lists in use.
	hotRefreshAge = 48 * time.Hour
	// hotReplayTimeout bounds one replay.
	hotReplayTimeout = 5 * time.Minute
	// hotSaveTimeout bounds one save; hotShutdownWait is how long a daemon
	// shutdown waits for the saves in flight.
	hotSaveTimeout  = 30 * time.Second
	hotShutdownWait = 5 * time.Second
	hotMagic        = "PTHOT1\n"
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

// encodeHotList is magic, the unix second it was recorded, the count, then
// (block, sha) per entry.
func encodeHotList(list []hotEntry, at time.Time) []byte {
	b := make([]byte, 0, len(hotMagic)+2*binary.MaxVarintLen64+len(list)*(binary.MaxVarintLen64+32))
	b = append(b, hotMagic...)
	b = binary.AppendUvarint(b, uint64(max(at.Unix(), 0)))
	b = binary.AppendUvarint(b, uint64(len(list)))
	for _, e := range list {
		b = binary.AppendUvarint(b, uint64(e.Blk))
		b = append(b, e.Sha[:]...)
	}
	return b
}

// decodeHotList parses a list. It came from the store: every count and
// block number is bounded before it is used.
func decodeHotList(b []byte) ([]hotEntry, time.Time, error) {
	if len(b) < len(hotMagic) || string(b[:len(hotMagic)]) != hotMagic {
		return nil, time.Time{}, errors.New("hot list: bad magic")
	}
	b = b[len(hotMagic):]
	sec, k := binary.Uvarint(b)
	if k <= 0 || sec > 1<<40 {
		return nil, time.Time{}, errors.New("hot list: bad time")
	}
	at := time.Unix(int64(sec), 0)
	b = b[k:]
	n, k := binary.Uvarint(b)
	if k <= 0 || n > uint64(4*max(hotMaxBlocks, 1024)) {
		return nil, time.Time{}, errors.New("hot list: bad count")
	}
	b = b[k:]
	out := make([]hotEntry, 0, n)
	for i := uint64(0); i < n; i++ {
		blk, k := binary.Uvarint(b)
		if k <= 0 || blk > 1<<40 || len(b) < k+32 {
			return nil, time.Time{}, errors.New("hot list: truncated")
		}
		var e hotEntry
		e.Blk = int64(blk)
		copy(e.Sha[:], b[k:k+32])
		b = b[k+32:]
		out = append(out, e)
	}
	return out, at, nil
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
	// final: the list this mount carries forward at its close (its own
	// recording); nil until the recording ended, or when it was too short.
	final     []hotEntry
	forwarded map[string]bool // image shas it wrote (or found) a list under
	// replayed: the list the open replayed (nil: none).
	replayed atomic.Pointer[hotReplayed]
	// replayDone is closed when the replay (or the look for a list) ends.
	replayDone chan struct{}
	// replay counters, for the log and tests.
	fetched, local, skipped atomic.Int64
}

type hotReplayed struct {
	list []hotEntry
	at   time.Time // when it was recorded
}

// guestReadKey tags the context of the guest's own reads (Mount.readAt and
// a write's read-modify-write) while the mount records: only those are its
// hot set, not a commit or helper view reading the same base.
type guestReadKey struct{}

func (m *Mount) guestCtx(ctx context.Context) context.Context {
	if !m.hot.rec.Load() {
		return ctx
	}
	return context.WithValue(ctx, guestReadKey{}, true)
}

// startHot begins recording and the replay of a mount a guest boots on.
func (m *Mount) startHot() {
	m.hot.replayDone = make(chan struct{})
	if _, ok := m.d.cfg.Objects.(HotLists); !ok || hotWindow <= 0 || m.d.ctx.Err() != nil {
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
func (m *Mount) noteHot(ctx context.Context, blk int64, sha Sha) {
	h := &m.hot
	if !h.rec.Load() || ctx.Value(guestReadKey{}) == nil {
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

// finishHot ends the recording and writes it under the base image, unless
// the list replayed at open already says about as much.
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
	if len(list) >= hotMinBlocks {
		h.final = list
	}
	prev := h.replayed.Load()
	if h.forwarded == nil {
		h.forwarded = map[string]bool{}
	}
	novel, dropped := 0, 0
	write := h.final != nil
	if write && prev != nil {
		novel, dropped = hotDiff(list, prev.list)
		write = novel*4 > len(list) || dropped*4 > len(prev.list) || time.Since(prev.at) > hotRefreshAge
	}
	if write || prev != nil {
		h.forwarded[base] = true
	}
	h.mu.Unlock()
	if write {
		log.Printf("[vold] %s hot set: %d blocks first read (%d not in the list replayed, %d of it unread), saved for image %.12s",
			m.key(), len(list), novel, dropped, base)
		m.d.saveHotAsync(m.org(), base, list)
	}
}

// hotDiff counts the blocks of list that prev lacks (novel) and of prev
// that list lacks (dropped).
func hotDiff(list, prev []hotEntry) (novel, dropped int) {
	in := make(map[int64]bool, len(prev))
	for _, e := range prev {
		in[e.Blk] = true
	}
	read := make(map[int64]bool, len(list))
	for _, e := range list {
		if !in[e.Blk] {
			novel++
		}
		read[e.Blk] = true
	}
	for blk := range in {
		if !read[blk] {
			dropped++
		}
	}
	return novel, dropped
}

// hotCommitted carries a closed mount's recording forward to the image a
// commit of it just landed (or it closed on). An open mount writes nothing
// here: one list per recording, and one per image its close leaves.
func (m *Mount) hotCommitted(imageSha string) {
	h := &m.hot
	if !m.closed.Load() || validSha(imageSha) != nil {
		return
	}
	h.mu.Lock()
	if h.final == nil || h.forwarded[imageSha] {
		h.mu.Unlock()
		return
	}
	h.forwarded[imageSha] = true
	final := h.final
	h.mu.Unlock()
	m.d.saveHotAsync(m.org(), imageSha, final)
}

// saveHotAsync writes a list to the store. It outlives the daemon's context
// (a list recorded up to a shutdown is still worth keeping), bounded by
// hotSaveTimeout; Shutdown waits for it a little (waitHotSaves).
func (d *Daemon) saveHotAsync(org, imageSha string, list []hotEntry) {
	hs, ok := d.cfg.Objects.(HotLists)
	if !ok || validID(org) != nil || validSha(imageSha) != nil {
		return
	}
	body := encodeHotList(list, time.Now())
	d.hotWG.Add(1)
	d.hotSaves.Add(1)
	go func() {
		defer d.hotWG.Done()
		defer d.hotSaves.Add(-1)
		ctx, cancel := context.WithTimeout(context.WithoutCancel(d.ctx), hotSaveTimeout)
		defer cancel()
		if err := hs.PutHotList(d.lane(ctx, "hot"), org, imageSha, body); err != nil {
			log.Printf("[vold] hot set of image %.12s: store: %v", imageSha, err)
		}
	}()
}

// finishAllHot ends every recording and waits (bounded) for the saves: a
// shutdown hands the mounts to the next daemon, which does not record them.
func (d *Daemon) finishAllHot() {
	for _, m := range d.All() {
		m.finishHot()
	}
	for deadline := time.Now().Add(hotShutdownWait); d.hotSaves.Load() > 0 && time.Now().Before(deadline); {
		time.Sleep(20 * time.Millisecond)
	}
}

// loadHot reads an image's list from the store. nil: none.
func (d *Daemon) loadHot(ctx context.Context, org, imageSha string) *hotReplayed {
	hs, ok := d.cfg.Objects.(HotLists)
	if !ok || validID(org) != nil || validSha(imageSha) != nil {
		return nil
	}
	b, err := hs.GetHotList(d.lane(ctx, "hot"), org, imageSha)
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) && ctx.Err() == nil {
			log.Printf("[vold] hot set of image %.12s: %v", imageSha, err)
		}
		return nil
	}
	l, at, err := decodeHotList(b)
	if err != nil {
		log.Printf("[vold] hot set of image %.12s: %v", imageSha, err)
		return nil
	}
	return &hotReplayed{list: l, at: at}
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

// hotBudget is how many blocks the replays running on the host may admit
// to L1 together: an eighth of it.
func (d *Daemon) hotBudget() int64 {
	if mx := d.l1.Max(); mx > 0 {
		return max(1, mx/8/BlockSize)
	}
	return 1 << 40
}

// replayHot fetches the blocks of base's list into L1, in list order.
func (m *Mount) replayHot(baseSha string) {
	d, h := m.d, &m.hot
	ctx, cancel := context.WithTimeout(d.ctx, hotReplayTimeout)
	defer cancel()
	start := time.Now()
	r := d.loadHot(ctx, m.org(), baseSha)
	if r == nil || len(r.list) == 0 {
		return
	}
	h.replayed.Store(r)
	list := r.list
	org, useL2 := m.org(), m.st.Policy.L2
	lctx := withHint(d.format(d.lane(ctx, "ra/hot/"+m.key()), m.st.Policy.Format))
	budget := d.hotBudget()
	var (
		next, taken atomic.Int64
		seenMu      sync.Mutex
		seen        = make(map[Sha]bool, len(list))
		stop        atomic.Bool
		wg          sync.WaitGroup
	)
	// What this replay admitted counts against the host's budget only
	// while it runs: by then the guest has read (or not) what it fetched.
	defer func() { d.hotBlocks.Add(-taken.Load()) }()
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
			if !d.l1.admits() {
				stop.Store(true)
				return
			}
			if d.hotBlocks.Add(1) > budget {
				d.hotBlocks.Add(-1)
				stop.Store(true)
				return
			}
			taken.Add(1)
			// While this mount's own commit uploads, only the first few
			// workers go on: its upload is the guest's durability.
			for w >= hotCommitWorkers && m.uploads.Load() > 0 && !stopped() {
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
