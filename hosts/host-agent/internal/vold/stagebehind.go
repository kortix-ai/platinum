//go:build linux

package vold

import (
	"container/heap"
	"context"
	"errors"
	"fmt"
	"log"
	"sort"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/regionalcache"
)

// Format 2 write-behind: a mount whose saves go behind the ack
// (behindEligible) gets its idle dirty blocks ready for that ack before
// any commit asks: the write-behind composes each one and makes it durable
// on L1 and the L2, pinned, exactly as the ack would (fastAckBlock). A
// commit that finds a block staged, and not written since (the format 1
// record rules: same epoch, same write sequence, same base block), takes
// its sha without composing it and its pins without writing it again, so a
// save of gigabytes the guest wrote over a minute acknowledges in about
// the time of its index and head CAS, as a format 1 save does.
//
// Nothing goes to S3 before the commit: a staged block is only a copy on
// this host's NVMe and on the L2, and only a commit's behind job turns it
// into chunks and recipes (chunkbehind.go), with that job's claims. So the
// sweep sees nothing new, a staged block the guest writes again is only
// a wasted copy, and a daemon that dies with blocks staged loses nothing
// a commit referenced: its L1 pins are in memory and go with it, the L2
// pins run out on their own.
//
// The pins: one L1 pin and one L2 hold (l2Tier.holds) per staged sha of a
// mount (blocks of the same content share them), released when no record
// names it any more, when its epoch is committed, or when the mount goes;
// a commit takes the pins of the blocks it puts behind the ack (they are
// then its job's). A released L2 pin whose unpin fails is counted against
// the bounds until it runs out (linger), and a block staged once in an
// epoch waits stageRestageIdle before it is staged again, so a block the
// guest rewrites every few seconds costs few pins.
//
// Staging needs a node that has said its pins are per holder and can be
// extended (regionalcache.PinCaps). On an older node a block has one pin,
// whoever took it, and another host's acknowledged commit may lean on it:
// a staged block let go could never be unpinned there, its pin would run
// out (an hour) counted against the bounds, and a guest that rewrites a lot
// would fill them. There nothing is staged (the record keeps the sha, and
// the commit pins the block at its ack, as without staging).
//
// Freshness: an L2 node that restarts drops its pins, so a commit takes
// only a stage pinned (or pinned again) within stageFresh; the write-behind
// extends a staged block's pin before then, without a write, for up to
// stageTakeMax after it was staged (a node that lost the block says so, and
// it is written again). A stage pin is held stageFresh longer than an
// ack's, so the job that takes one has fastAckPinFor of it, as for a block
// the ack pins.
//
// Bound: staged bytes count with the mount's and the host's unsaved bytes
// (behindBounds); past them the write-behind stages nothing more and the
// commit does the rest at its ack, as before.
//
// Seeds. Staged blocks of new data (the base block is a hole) are also
// chunked ahead of the commit, a few hundred at a time, one seed at a time
// on the host (seedStaged): the seed write cuts them (each run of
// consecutive blocks as one stream), claims and packs the chunks the
// catalog does not have, stores the packs and reports them, and hands the
// checked recipes back instead of storing them. The commit's behind job
// then stores those recipes after claiming their packs (the claim is the
// sweep's fence, as for any chunk a writer reuses) and plans only the rest,
// so the chunk write left after the ack is mostly recipe PUTs.
//   - A recipe is stored only by the commit that names its block, and only
//     under that block's sha: a block written again after its seed has
//     another sha, and its seed recipe is never stored.
//   - A seed's packs are referenced by nothing until then. A pack the
//     sweep took meanwhile (a seed older than its window) cannot be
//     claimed, and the job plans that block itself. A seed is at most
//     stageTakeMax older than the commit that takes it
//     (TestStageKeepsTheGCMargin).
//   - Seed recipes live in memory: a restart loses them (the job plans
//     everything), and the seed's packs are garbage for the sweep.
//   - The pins of a block a seed is reading are let go only once it ends.
// A seed cuts without the file layout (the index is the commit's), so a
// small file's chunks rarely match what the catalog has: dedup across
// volumes is what large files keep. Edits of existing blocks are not
// seeded (the commit inherits their unchanged units from the base).

var (
	// stageFresh: a commit takes a stage pinned on the L2 at most this long
	// ago; stageRefreshAfter: the write-behind pins one again past this age.
	stageFresh        = 60 * time.Second
	stageRefreshAfter = 40 * time.Second
	// stageTakeMax: a block staged longer ago than this is not pinned again
	// (the ack pins it), and not seeded past half of it.
	stageTakeMax = 15 * time.Minute
	// stageRestageIdle: a block staged once in an epoch is staged again only
	// after this long unwritten.
	stageRestageIdle = 30 * time.Second
	// seedMin, seedMax: staged blocks of new data one seed takes.
	seedMin = 64
	seedMax = 512
)

// stageUntil is how long a stage's L2 pin is asked for: the ack's pin plus
// the freshness window, inside the node's MaxPinFor.
func stageUntil(now time.Time) time.Time { return now.Add(fastAckPinFor + stageFresh) }

// stagePin is one staged sha of a mount.
type stagePin struct {
	key   string
	n     int // records naming it
	node  string
	first time.Time // staged
	at    time.Time // last pinned on the L2
	epoch int
	// blk is a block it was staged for; hole: that block's base is a hole
	// (new data, which a seed chunks).
	blk  int64
	hole bool
	// seeding: a seed reads it; dropped: let go meanwhile, released when
	// the seed ends. recipe is what a seed made of it (encoded).
	seeding, dropped, refreshing bool
	recipe                       []byte
	// legacy: the node stopped extending pins since: not refreshed or
	// seeded, it goes stale and the ack pins its block again.
	legacy bool
}

// stageCaps reports whether the node holding a block keeps pins per holder
// and extends them: what staging it needs.
func (d *Daemon) stageCaps(org, sha string) bool {
	holder, extend := d.l2.pinCaps(org, sha)
	return holder && extend
}

// releaseL2 lets go of one hold of an L2 pin (l2Tier.unpin). A pin left on
// the node counts against the bounds until until (linger); one the node let
// go clears an earlier entry of it.
func (d *Daemon) releaseL2(org, sha string, stored bool, until time.Time) {
	switch d.l2.unpin(org, sha, stored) {
	case pinReleased:
		d.unlinger(org, sha)
	case pinLeft:
		d.lingerUntil(org, sha, until)
	}
}

// releaseStrayL2 lets go of a pin this host took again for a stage let go
// meanwhile (no hold of its own), unless a holder here pins the block.
func (d *Daemon) releaseStrayL2(org, sha string, until time.Time) {
	if d.l2.held(org, sha) > 0 {
		return
	}
	if holder, _ := d.l2.pinCaps(org, sha); holder && d.l2.unpinNode(org, sha) {
		d.unlinger(org, sha)
		return
	}
	d.lingerUntil(org, sha, until)
}

func (d *Daemon) lingerUntil(org, sha string, until time.Time) {
	if until.IsZero() || !time.Now().Before(until) {
		return
	}
	k := org + "/" + sha
	d.lingerMu.Lock()
	defer d.lingerMu.Unlock()
	if d.linger == nil {
		d.linger = map[string]time.Time{}
	}
	if cur, ok := d.linger[k]; ok && !until.After(cur) {
		return
	}
	d.linger[k] = until
	heap.Push(&d.lingerQ, lingerItem{key: k, until: until})
}

func (d *Daemon) unlinger(org, sha string) {
	d.lingerMu.Lock()
	delete(d.linger, org+"/"+sha) // its queue entry goes when it runs out
	d.lingerMu.Unlock()
}

// lingerBytes are the released L2 pins left to run out on the node (not
// stored, on a node without holder pins, or an unpin that failed), until
// they do: a running count, the expired taken off a queue by time.
func (d *Daemon) lingerBytes() int64 {
	d.lingerMu.Lock()
	defer d.lingerMu.Unlock()
	now := time.Now()
	for d.lingerQ.Len() > 0 && !now.Before(d.lingerQ[0].until) {
		it := heap.Pop(&d.lingerQ).(lingerItem)
		if cur, ok := d.linger[it.key]; ok && cur.Equal(it.until) {
			delete(d.linger, it.key)
		}
	}
	return int64(len(d.linger)) * BlockSize
}

// stageOK reports whether the write-behind stages this mount's blocks
// instead of storing them: a format 2 mount whose saves go behind the ack.
func (m *Mount) stageOK(p Policy) bool {
	chunked := p.Format >= FormatChunked && m.d.cfg.Chunks != nil
	return m.behindEligible(p, chunked)
}

// stagedBytes is what this mount has staged.
func (m *Mount) stagedBytes() int64 {
	m.wb.mu.Lock()
	defer m.wb.mu.Unlock()
	return int64(len(m.wb.pins)+m.wb.reserved) * BlockSize
}

// lingerItem is one lingering pin's expiry; lingerQueue orders them (a
// later entry for the same key supersedes an earlier one).
type lingerItem struct {
	key   string
	until time.Time
}

type lingerQueue []lingerItem

func (q lingerQueue) Len() int           { return len(q) }
func (q lingerQueue) Less(i, j int) bool { return q[i].until.Before(q[j].until) }
func (q lingerQueue) Swap(i, j int)      { q[i], q[j] = q[j], q[i] }
func (q *lingerQueue) Push(x any)        { *q = append(*q, x.(lingerItem)) }
func (q *lingerQueue) Pop() any {
	old := *q
	it := old[len(old)-1]
	*q = old[:len(old)-1]
	return it
}

// stageHostUsed is the host's unsaved, admitted, staged and lingering bytes.
func (d *Daemon) stageHostUsed() int64 {
	return d.behindUsed() + d.stagedBytes.Load() + d.lingerBytes()
}

// stageRoom reports whether one more block may be staged: the mount's and
// the host's unsaved and staged bytes stay under their bounds.
func (m *Mount) stageRoom() bool {
	mountMax, hostMax := m.d.behindBounds()
	if m.behind.bytes.Load()+m.behind.reserved.Load()+m.stagedBytes()+BlockSize > mountMax {
		return false
	}
	return m.d.stageHostUsed()+BlockSize <= hostMax
}

// reserveStage takes the room for one block about to be staged, under both
// bounds at once (stagings run in parallel); stage settles it.
func (m *Mount) reserveStage() bool {
	mountMax, hostMax := m.d.behindBounds()
	if m.d.stagedBytes.Add(BlockSize)+m.d.behindUsed()+m.d.lingerBytes() > hostMax {
		m.d.stagedBytes.Add(-BlockSize)
		return false
	}
	s := &m.wb
	s.mu.Lock()
	defer s.mu.Unlock()
	if m.behind.bytes.Load()+m.behind.reserved.Load()+int64(len(s.pins)+s.reserved+1)*BlockSize > mountMax {
		m.d.stagedBytes.Add(-BlockSize)
		return false
	}
	s.reserved++
	return true
}

// stage makes a composed block durable on L1 and the L2 for a later ack,
// or counts one more record of a sha already staged. Not staged: over (the
// bounds are reached), or L1 or the L2 refused it.
func (w *writeBehind) stage(ctx context.Context, m *Mount, epoch int, blk int64, hole bool, sha Sha, buf []byte) (staged, over bool) {
	s := &m.wb
	key := sha.String()
	s.mu.Lock()
	if p := s.pins[key]; p != nil {
		p.n++
		s.mu.Unlock()
		return true, false
	}
	s.mu.Unlock()
	org := m.org()
	if !m.d.stageCaps(org, key) {
		w.noCaps.Add(1)
		return false, false
	}
	if !m.reserveStage() {
		w.overBound.Add(1)
		return false, true
	}
	now := time.Now()
	// Staging is ahead of any commit: it yields the node's pinned-write
	// gate to the commits' own waves.
	node, err := m.d.fastAckBlockUntil(regionalcache.PinInBackground(ctx), org, key, buf, stageUntil(now))
	ok := err == nil
	s.mu.Lock()
	defer s.mu.Unlock()
	s.reserved--
	if !ok {
		m.d.stagedBytes.Add(-BlockSize)
		return false, false
	}
	if s.pins == nil {
		s.pins = map[string]*stagePin{}
	}
	if p := s.pins[key]; p != nil {
		// Staged meanwhile for another block: one hold is enough.
		p.n++
		m.d.l1.Unpin(org, key)
		go m.d.releaseL2(org, key, false, stageUntil(now))
		m.d.stagedBytes.Add(-BlockSize)
		return true, false
	}
	s.pins[key] = &stagePin{key: key, n: 1, node: node, first: now, at: now, epoch: epoch, blk: blk, hole: hole}
	w.staged.Add(1)
	return true, false
}

// dropPinLocked lets go of a staged sha (s.mu held): its bytes, its L1 pin
// and its L2 hold. One a seed is reading goes when the seed ends.
func (m *Mount) dropPinLocked(p *stagePin) {
	s := &m.wb
	delete(s.pins, p.key)
	if p.seeding {
		p.dropped = true
		if s.dying == nil {
			s.dying = map[string]*stagePin{}
		}
		s.dying[p.key] = p
		return
	}
	m.d.stagedBytes.Add(-BlockSize)
	org := m.org()
	m.d.l1.Unpin(org, p.key)
	go m.d.releaseL2(org, p.key, false, stageUntil(p.at))
}

// unstageLocked drops one record's hold on a staged sha (s.mu held).
func (m *Mount) unstageLocked(key string) {
	p := m.wb.pins[key]
	if p == nil {
		return
	}
	if p.n--; p.n > 0 {
		return
	}
	m.dropPinLocked(p)
}

// releaseStaged lets go of the staged pins of epochs up to id (all: every
// epoch), whatever records name them.
func (m *Mount) releaseStaged(id int, all bool) {
	s := &m.wb
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, p := range s.pins {
		if all || p.epoch <= id {
			m.dropPinLocked(p)
		}
	}
}

// stagedFirst orders a commit's changed blocks with the staged ones first,
// so the part of a commit that fits under the unsaved bounds is the part
// that costs its ack nothing.
func (m *Mount) stagedFirst(blocks []behindBlock) {
	s := &m.wb
	s.mu.Lock()
	if len(s.pins) == 0 {
		s.mu.Unlock()
		return
	}
	staged := make(map[string]bool, len(s.pins))
	for k := range s.pins {
		staged[k] = true
	}
	s.mu.Unlock()
	sort.SliceStable(blocks, func(a, b int) bool { return staged[blocks[a].Sha] && !staged[blocks[b].Sha] })
}

// takeStaged hands the pins of the staged blocks among blocks to a commit:
// the sha's node, for each one taken, and the recipes seeds made of them.
// Only a stage pinned on the L2 within its freshness window is taken (a
// node that restarted since dropped older pins); the ack pins the others
// again.
func (m *Mount) takeStaged(blocks []behindBlock) (nodes map[string]string, recipes map[Sha][]byte) {
	s := &m.wb
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, b := range blocks {
		p := s.pins[b.Sha]
		if p == nil || p.refreshing || time.Since(p.at) > stageFresh {
			continue
		}
		if nodes == nil {
			nodes = map[string]string{}
		}
		nodes[b.Sha] = p.node
		if p.recipe != nil {
			if sha, err := ParseSha(b.Sha); err == nil {
				if recipes == nil {
					recipes = map[Sha][]byte{}
				}
				recipes[sha] = p.recipe
			}
		}
		delete(s.pins, b.Sha)
		m.d.stagedBytes.Add(-BlockSize)
	}
	return nodes, recipes
}

// stageExtendBatch is how many staged blocks one extend request names.
const stageExtendBatch = 1024

// refreshStaged pins the mount's staged blocks on the L2 again before they
// stop being fresh, for up to stageTakeMax after they were staged.
func (w *writeBehind) refreshStaged(m *Mount) {
	s := &m.wb
	s.mu.Lock()
	var todo []*stagePin
	for _, p := range s.pins {
		if !p.refreshing && !p.legacy && time.Since(p.at) > stageRefreshAfter && time.Since(p.first) < stageTakeMax {
			p.refreshing = true
			todo = append(todo, p)
		}
	}
	s.mu.Unlock()
	if len(todo) == 0 {
		return
	}
	org := m.org()
	now := time.Now()
	until := stageUntil(now)
	// settle ends one stage's refresh: ok moves its freshness (and the node
	// that holds it); legacy marks a node that cannot extend.
	settle := func(p *stagePin, ok, legacy bool, node string) {
		s.mu.Lock()
		p.refreshing = false
		p.legacy = p.legacy || legacy
		if ok {
			p.at, p.node = now, node
		}
		gone := s.pins[p.key] != p // let go meanwhile (a take skips a stage being refreshed)
		s.mu.Unlock()
		if ok && gone {
			m.d.releaseStrayL2(org, p.key, until)
		}
	}
	// No write: the node extends this host's pin of the blocks it has, a
	// batch to a request. One it lost (a holder node, so a pin of ours) is
	// written again; a node that stopped extending leaves the stage to go
	// stale; one not reached is tried again on the next pass.
	var batch []*stagePin
	for _, p := range todo {
		if m.d.stageCaps(org, p.key) {
			batch = append(batch, p)
		} else {
			settle(p, false, true, "")
		}
	}
	var wg sync.WaitGroup
	for len(batch) > 0 {
		n := min(len(batch), stageExtendBatch)
		group := batch[:n]
		batch = batch[n:]
		shas := make([]string, len(group))
		for i, p := range group {
			shas[i] = p.key
		}
		w.sem <- struct{}{}
		ctx, cancel := context.WithTimeout(m.d.lane(m.d.ctx, "wb/"+m.key()), 10*time.Second)
		failed := m.d.l2.extendPins(ctx, org, shas, until)
		cancel()
		<-w.sem
		for _, p := range group {
			err := failed[p.key]
			switch {
			case err == nil:
				s.mu.Lock()
				node := p.node
				s.mu.Unlock()
				settle(p, true, false, node)
			case errors.Is(err, regionalcache.ErrMiss):
				w.sem <- struct{}{}
				wg.Add(1)
				go func(p *stagePin) {
					defer wg.Done()
					defer func() { <-w.sem }()
					ctx, cancel := context.WithTimeout(m.d.lane(m.d.ctx, "wb/"+m.key()), 5*time.Second)
					defer cancel()
					s.mu.Lock()
					node := p.node
					s.mu.Unlock()
					ok := false
					buf := make([]byte, BlockSize)
					if _, err := m.d.l1.ReadAt(ctx, org, p.key, buf, 0, func(context.Context) ([]byte, error) { return nil, errRecompose }); err == nil {
						var perr error
						node, perr = m.d.l2.putPinned(ctx, org, p.key, buf, until)
						ok = perr == nil
					}
					settle(p, ok, false, node)
				}(p)
			default:
				settle(p, false, errors.Is(err, regionalcache.ErrUnsupported), "")
			}
		}
	}
	wg.Wait()
}

// seedStaged starts a seed of the mount's staged blocks of new data, when
// there are enough of them and no other seed runs on the host.
func (w *writeBehind) seedStaged(m *Mount) {
	if w.noSeed || w.d.commitUploads.Load() > 0 || !w.seedBusy.CompareAndSwap(false, true) {
		return
	}
	s := &m.wb
	s.mu.Lock()
	var todo []*stagePin
	for _, p := range s.pins {
		if p.hole && !p.seeding && !p.legacy && p.recipe == nil && time.Since(p.first) < stageTakeMax/2 {
			todo = append(todo, p)
		}
	}
	if len(todo) < seedMin {
		s.mu.Unlock()
		w.seedBusy.Store(false)
		return
	}
	sort.Slice(todo, func(a, b int) bool { return todo[a].blk < todo[b].blk })
	if len(todo) > seedMax {
		todo = todo[:seedMax]
	}
	shas := map[int64]string{}
	if act := m.ls.Load().active; act != nil {
		s.wholeThrough = max(s.wholeThrough, act.id)
	}
	for _, p := range todo {
		p.seeding = true
		shas[p.blk] = p.key
	}
	s.mu.Unlock()
	go func() {
		defer w.seedBusy.Store(false)
		w.seed(m, todo, shas)
	}()
}

// seed chunks staged blocks (by block, their shas) ahead of the commit and
// keeps the recipes on their pins.
func (w *writeBehind) seed(m *Mount, pins []*stagePin, shas map[int64]string) {
	t0 := time.Now()
	org := m.org()
	var res ChunkedResult
	err := func() error {
		defer faultsAsPanics()()
		ctx, cancel := context.WithTimeout(m.d.lane(m.d.ctx, "seed/"+m.key()), 10*time.Minute)
		defer cancel()
		hctx, release, err := m.d.hold(ctx, HoldReq{Since: t0, Blocks: len(shas)})
		if err != nil {
			return err
		}
		defer release()
		blocks := make(map[int64]Sha, len(shas))
		var order []int64
		for blk, key := range shas {
			sha, err := ParseSha(key)
			if err != nil {
				return err
			}
			blocks[blk] = sha
			order = append(order, blk)
		}
		sort.Slice(order, func(a, b int) bool { return order[a] < order[b] })
		// Each run of consecutive blocks is cut as one stream.
		var files []FileExtents
		for i := 0; i < len(order); {
			j := i + 1
			for j < len(order) && order[j] == order[j-1]+1 {
				j++
			}
			files = append(files, FileExtents{Ino: uint64(1<<62 + i), Extents: []FileExtent{{FileOff: 0, ImageOff: order[i] * BlockSize, Len: int64(j-i) * BlockSize}}})
			i = j
		}
		w.seeds.Add(1)
		return safely(func() error {
			var werr error
			res, werr = m.d.cfg.Chunks.WriteChunked(m.d.format(hctx, FormatChunked), ChunkedReq{
				Org: org, VolumeID: m.st.VolumeID, CommitID: fmt.Sprintf("seed_%s_%d", m.st.MountID, w.seeds.Load()),
				Image: stagedImage{d: m.d, org: org, shas: shas, size: m.ls.Load().base.SizeBytes}, Dirty: func(int64) bool { return true },
				Blocks: blocks, Base: map[int64]Sha{}, Files: files, Seed: true,
			})
			return werr
		})
	}()
	kept := m.seedDone(pins, res.Seeded, err)
	if err != nil {
		log.Printf("[vold] %s seed of %d staged blocks: %v", m.key(), len(shas), err)
		return
	}
	log.Printf("[vold] %s seeded %d staged blocks (%d recipes kept): packs=%d new=%d (%d B) dedup=%d uploaded=%d B plan=%dms %s in %s",
		m.key(), len(shas), kept, res.Packs, res.NewChunks, res.NewBytes, res.DedupChunks, res.UploadedBytes, res.PlanMs, res.timing(), time.Since(t0).Round(time.Millisecond))
}

// seedDone ends a seed: its recipes go on the pins still staged, and the
// pins let go while it read them are released now.
func (m *Mount) seedDone(pins []*stagePin, seeded map[int64][]byte, err error) (kept int) {
	s := &m.wb
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, p := range pins {
		p.seeding = false
		if p.dropped {
			// Let go while the seed read it: released now.
			delete(s.dying, p.key)
			m.dropPinLocked(p)
			continue
		}
		if raw := seeded[p.blk]; err == nil && raw != nil && s.pins[p.key] == p {
			p.recipe = raw
			kept++
		}
	}
	return kept
}

// stagedImage is the image a seed reads: staged blocks from L1 (pinned
// there), zeros elsewhere.
type stagedImage struct {
	d    *Daemon
	org  string
	shas map[int64]string
	size int64
}

func (v stagedImage) Size() int64 { return v.size }

func (v stagedImage) ReadAt(ctx context.Context, p []byte, off int64) error {
	for len(p) > 0 {
		blk, in := off/BlockSize, off%BlockSize
		n := min(int64(len(p)), BlockSize-in)
		if sha, ok := v.shas[blk]; ok {
			if _, err := v.d.l1.ReadAt(ctx, v.org, sha, p[:n], in, func(context.Context) ([]byte, error) { return nil, errRecompose }); err != nil {
				return err
			}
		} else {
			clear(p[:n])
		}
		p, off = p[n:], off+n
	}
	return nil
}
