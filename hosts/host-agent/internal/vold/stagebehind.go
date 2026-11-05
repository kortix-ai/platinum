//go:build linux

package vold

import (
	"context"
	"fmt"
	"log"
	"sort"
	"time"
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
// pins run out on their own (fastAckPinFor).
//
// The pins: one L1 pin per staged sha of a mount (blocks of the same
// content share it), released when no record names it any more, when its
// epoch is committed, or when the mount goes; a commit takes the pins of the
// blocks it puts behind the ack (they are then its job's). The L2 pin of a
// sha is not refcounted by the node, so a staged block the commit does not
// take is not unpinned on the L2: its pin runs out instead, and the
// staging bound keeps what is left that way in check.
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
//     claimed, and the job plans that block itself.
//   - Seed recipes live in memory: a restart loses them (the job plans
//     everything), and the seed's packs are garbage for the sweep.
// A seed cuts without the file layout (the index is the commit's), so a
// small file's chunks rarely match what the catalog has: dedup across
// volumes is what large files keep. Edits of existing blocks are not
// seeded (the commit inherits their unchanged units from the base).

// stageTakeMax: a commit takes a staged block's pins only this soon after
// they were made. The L2 pin lasts fastAckPinFor; the behind job that
// inherits it needs the rest. An older one is pinned again at the ack.
const stageTakeMax = 15 * time.Minute

// stagePin is one staged sha of a mount.
type stagePin struct {
	n     int // records naming it
	node  string
	at    time.Time
	epoch int
	// blk is a block it was staged for; hole: that block's base is a hole
	// (new data, which a seed chunks).
	blk  int64
	hole bool
	// seeding: a seed has it; recipe is what a seed made of it (encoded).
	seeding bool
	recipe  []byte
}

// seedMin, seedMax: staged blocks of new data one seed takes. Vars for
// tests.
var (
	seedMin = 64
	seedMax = 512
)

// stageOK reports whether the write-behind stages this mount's blocks
// instead of storing them: a format 2 mount whose saves go behind the ack.
func (m *Mount) stageOK(st mountState) bool {
	chunked := st.Policy.Format >= FormatChunked && m.d.cfg.Chunks != nil
	return m.behindEligible(st, chunked, st.Policy.Format == FormatPacked)
}

// stageRoom reports whether one more block may be staged: the mount's and
// the host's unsaved and staged bytes stay under their bounds.
func (m *Mount) stageRoom() bool {
	mountMax, hostMax := m.d.behindBounds()
	m.wb.mu.Lock()
	staged := int64(len(m.wb.pins)+m.wb.reserved) * BlockSize
	m.wb.mu.Unlock()
	if m.behind.bytes.Load()+staged+BlockSize > mountMax {
		return false
	}
	_, host := m.d.BehindBacklog()
	return host+m.d.stagedBytes.Load()+BlockSize <= hostMax
}

// reserveStage takes the room for one block about to be staged, under both
// bounds at once (stagings run in parallel); stage settles it.
func (m *Mount) reserveStage() bool {
	mountMax, hostMax := m.d.behindBounds()
	_, host := m.d.BehindBacklog()
	if m.d.stagedBytes.Add(BlockSize)+host > hostMax {
		m.d.stagedBytes.Add(-BlockSize)
		return false
	}
	s := &m.wb
	s.mu.Lock()
	defer s.mu.Unlock()
	if m.behind.bytes.Load()+int64(len(s.pins)+s.reserved+1)*BlockSize > mountMax {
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
	if !m.reserveStage() {
		w.overBound.Add(1)
		return false, true
	}
	org := m.org()
	node, ok := m.d.fastAckBlock(ctx, org, key, buf)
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
		// Staged meanwhile for another block: one pin is enough.
		p.n++
		m.d.l1.Unpin(org, key)
		m.d.stagedBytes.Add(-BlockSize)
		return true, false
	}
	s.pins[key] = &stagePin{n: 1, node: node, at: time.Now(), epoch: epoch, blk: blk, hole: hole}
	w.staged.Add(1)
	return true, false
}

// unstageLocked drops one record's hold on a staged sha (s.mu held).
func (m *Mount) unstageLocked(key string) {
	s := &m.wb
	p := s.pins[key]
	if p == nil {
		return
	}
	if p.n--; p.n > 0 {
		return
	}
	delete(s.pins, key)
	m.d.stagedBytes.Add(-BlockSize)
	m.d.l1.Unpin(m.org(), key)
}

// releaseStaged lets go of the staged pins of epochs up to id (all: every
// epoch), whatever records name them.
func (m *Mount) releaseStaged(id int, all bool) {
	s := &m.wb
	s.mu.Lock()
	defer s.mu.Unlock()
	for key, p := range s.pins {
		if all || p.epoch <= id {
			delete(s.pins, key)
			m.d.stagedBytes.Add(-BlockSize)
			m.d.l1.Unpin(m.org(), key)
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
// the sha's node, for each one taken, and the recipes seeds made of them. A
// pin older than stageTakeMax is not taken (the ack pins its block again).
func (m *Mount) takeStaged(blocks []behindBlock) (nodes map[string]string, recipes map[Sha][]byte) {
	s := &m.wb
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, b := range blocks {
		p := s.pins[b.Sha]
		if p == nil || time.Since(p.at) > stageTakeMax {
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

// seedStaged starts a seed of the mount's staged blocks of new data, when
// there are enough of them and no other seed runs on the host.
func (w *writeBehind) seedStaged(m *Mount) {
	if w.noSeed || w.d.commitUploads.Load() > 0 || !w.seedBusy.CompareAndSwap(false, true) {
		return
	}
	s := &m.wb
	s.mu.Lock()
	var todo []*stagePin
	shas := map[int64]string{}
	for key, p := range s.pins {
		if p.hole && !p.seeding && p.recipe == nil && time.Since(p.at) < stageTakeMax/2 {
			todo = append(todo, p)
			shas[p.blk] = key
		}
	}
	if len(todo) < seedMin {
		s.mu.Unlock()
		w.seedBusy.Store(false)
		return
	}
	sort.Slice(todo, func(a, b int) bool { return todo[a].blk < todo[b].blk })
	if len(todo) > seedMax {
		for _, p := range todo[seedMax:] {
			delete(shas, p.blk)
		}
		todo = todo[:seedMax]
	}
	for _, p := range todo {
		p.seeding = true
	}
	s.mu.Unlock()
	go func() {
		defer w.seedBusy.Store(false)
		w.seed(m, shas)
	}()
}

// seed chunks staged blocks (by block, their shas) ahead of the commit and
// keeps the recipes on their pins.
func (w *writeBehind) seed(m *Mount, shas map[int64]string) {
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
	s := &m.wb
	s.mu.Lock()
	kept := 0
	for blk, key := range shas {
		p := s.pins[key]
		if p == nil {
			continue // taken by a commit, or let go, meanwhile
		}
		p.seeding = false
		if raw := res.Seeded[blk]; err == nil && raw != nil {
			p.recipe = raw
			kept++
		}
	}
	s.mu.Unlock()
	if err != nil {
		log.Printf("[vold] %s seed of %d staged blocks: %v", m.key(), len(shas), err)
		return
	}
	log.Printf("[vold] %s seeded %d staged blocks (%d recipes kept): packs=%d new=%d (%d B) dedup=%d uploaded=%d B plan=%dms in %s",
		m.key(), len(shas), kept, res.Packs, res.NewChunks, res.NewBytes, res.DedupChunks, res.UploadedBytes, res.PlanMs, time.Since(t0).Round(time.Millisecond))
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
