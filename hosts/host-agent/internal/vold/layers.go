//go:build linux

package vold

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"
)

// epoch is one overlay generation: a sparse file the size of the image plus
// its unit bitmap. Writes go only to the active epoch; frozen epochs wait for
// their commit and are then merged into the base map and deleted.
type epoch struct {
	id       int
	ovl      *os.File
	bm       *epochBitmap
	commitID string
	crash    bool                    // switched without a guest freeze: publish after journal replay
	replay   atomic.Pointer[Scratch] // the journal replay of a crash epoch, once done
	live     atomic.Bool             // a crash epoch whose guest kept running: its replay stays off the device
	pause    time.Duration           // how long the guest was frozen for it
	sync     time.Duration           // the guest sync before the freeze
	// cut (unix ns): every guest change that completed before it is in
	// this epoch's image or an earlier one (the freeze or unmount wrote it
	// back). 0: unknown (a crash epoch, or one from an earlier process).
	cut int64
	// carrier: no epoch at all, only the base, committed to carry the
	// removed copies a commit could not (see Mount.carrierWanted).
	carrier bool
	// adopt: the adoption records as they stood when the epoch was taken
	// (adoptTaken), which every attempt to commit it sends. A copy recorded
	// later was renamed into place later, so it is not in this image; one
	// recorded earlier may be, though a newer copy has replaced its record
	// since. Not taken (an epoch from an earlier process, a carrier): the
	// records at each attempt.
	adopt      []AdoptEntry
	adoptTaken bool
	// logEarly: the index sha of the attempt whose self-contained change
	// log entries were queued before its commit (commitEpoch). A retry
	// with the same image sends them again only if its index differs.
	logEarly string
	// idxKeep: the file index a failed try built, for the next try of the
	// same epoch over the same base (idxkeep.go).
	idxKeep atomic.Pointer[keptIndex]
	// firstWrite (unix ns): the epoch's first write (noteWrite), the age of
	// its oldest unsaved byte. 0: none yet, or unknown (see UnsavedSince).
	firstWrite atomic.Int64
	// journal: what earlier tries to commit the epoch stored (format 2), so
	// a try that fails part way leaves the next less to upload, in this
	// process or after a restart (chunkjournal.go). Set by the first try,
	// under commitMu and jmu.
	journal *chunkJournal
	// oldJournal: the journal file an earlier mount of the epoch left, as
	// it was when the epoch opened (removed with the epoch even if no try
	// read it).
	oldJournal os.FileInfo
	// jmu guards journal and oldJournal: a landed commit drops them while
	// the epoch's removal, once its readers drain, may drop them too.
	jmu sync.Mutex
	// holdSince is the first try to commit the epoch, and holdNeed the
	// most a try held of the host's commit memory (Config.Hold). In memory
	// only, under commitMu.
	holdSince time.Time
	holdNeed  int64
	// l1Kept: the composed blocks the epoch's commit tries put in L1, held
	// against the format 2 budget (composeKeep) so a retry does not spend it
	// again.
	l1Kept atomic.Int64
	// tried: an earlier try of commitID may have run, in this process or in
	// one before a restart or a host-agent upgrade (every recovered frozen
	// epoch). Its next try looks the commit up before writing the commit's
	// files (lookupLanded).
	tried atomic.Bool
}

func epochPaths(dir string, id int) (ovl, bm string) {
	return filepath.Join(dir, fmt.Sprintf("epoch-%d.ovl", id)), filepath.Join(dir, fmt.Sprintf("epoch-%d.bitmap", id))
}

func openEpoch(dir string, id int, size int64) (*epoch, error) {
	op, bp := epochPaths(dir, id)
	f, err := os.OpenFile(op, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return nil, err
	}
	if st, err := f.Stat(); err != nil || st.Size() != size {
		if err := f.Truncate(size); err != nil {
			f.Close()
			return nil, err
		}
	}
	bm, err := openBitmap(bp, size/BlockSize)
	if err != nil {
		f.Close()
		return nil, err
	}
	e := &epoch{id: id, ovl: f, bm: bm}
	if st, err := os.Stat(journalPath(dir, id)); err == nil {
		e.oldJournal = st
	}
	return e, nil
}

func (e *epoch) close() {
	e.dropIndex()
	e.jmu.Lock()
	j := e.journal
	e.jmu.Unlock()
	j.close()
	e.bm.close()
	e.ovl.Close()
	e.rp().Close()
}

func replayPath(dir string, id int) string {
	return filepath.Join(dir, fmt.Sprintf("epoch-%d.replay", id))
}

// remove deletes the epoch's files, but only while the paths still name
// these files: a deferred removal must never hit a later mount's epoch that
// reused the directory and the number.
func (e *epoch) remove(dir string) {
	op, bp := epochPaths(dir, e.id)
	for _, pf := range []struct {
		path string
		f    *os.File
	}{{op, e.ovl}, {bp, e.bm.f}} {
		if a, err := pf.f.Stat(); err == nil {
			if b, err := os.Stat(pf.path); err == nil && os.SameFile(a, b) {
				_ = os.Remove(pf.path)
			}
		}
	}
	if e.rp() != nil {
		e.rp().Remove()
	}
	e.dropJournal(dir)
	e.close()
}

// layerSet is an immutable snapshot of a mount's read stack. Readers pin one
// with acquire; publishing a new set never blocks them, and files only close
// once every set that referenced them has drained.
type layerSet struct {
	active *epoch   // nil for a read-only mount
	frozen []*epoch // newest first
	base   *ImageMap
	refs   atomic.Int64
	// commit: a commit's own view of its epoch, which a live crash epoch's
	// journal replay is part of. Every other reader (the guest's device)
	// never sees that replay: the units it changed are shielded instead.
	commit bool
}

// rp is the epoch's journal replay, nil until done.
func (e *epoch) rp() *Scratch { return e.replay.Load() }

// replayFor is the replay a reader of the epoch sees: none of a live crash
// epoch's for the guest (commit=false), whose device must keep the bytes it
// wrote (shieldReplay).
func (e *epoch) replayFor(commit bool) *Scratch {
	// The replay first: one stored was stored after live, so live reads
	// true with it.
	r := e.replay.Load()
	if r != nil && !commit && e.live.Load() {
		return nil
	}
	return r
}

// source of one unit in a layer set.
type unitSrc struct {
	ep   *epoch // nil: base
	zero bool
}

func (ls *layerSet) unitSource(u int64, skipActive bool) unitSrc {
	if ls.active != nil && !skipActive {
		switch ls.active.bm.state(u) {
		case unitWritten:
			return unitSrc{ep: ls.active}
		case unitZero:
			return unitSrc{zero: true}
		}
	}
	for _, e := range ls.frozen {
		if e.replayFor(ls.commit).Has(u) {
			return unitSrc{ep: e}
		}
		switch e.bm.state(u) {
		case unitWritten:
			return unitSrc{ep: e}
		case unitZero:
			return unitSrc{zero: true}
		}
	}
	return unitSrc{}
}

// zeroRun reports how many units from u on, up to lim and within u's block,
// already read as zeros through the whole stack, so zeroing them would change
// nothing: 0 when u itself does not. A block untouched in every layer over a
// hole in the base answers for all its units at once. The caller has checked
// replayPending.
func (ls *layerSet) zeroRun(u, lim int64) int64 {
	blk := u / unitsPerBlock
	if blk >= ls.base.NBlocks() {
		return 0
	}
	if ls.base.Blocks[blk].IsZero() && !ls.blockTouched(blk) {
		return min(lim, (blk+1)*unitsPerBlock) - u
	}
	if ls.readsZero(u) {
		return 1
	}
	return 0
}

// dataEnd returns the unit after u up to which u's data status is known
// without asking per unit: the end of u's block (capped at lim) when no layer
// touched it and the base holds data there, else u+1. The caller has checked
// that u does not read as zero.
func (ls *layerSet) dataEnd(u, lim int64) int64 {
	blk := u / unitsPerBlock
	if blk < ls.base.NBlocks() && !ls.base.Blocks[blk].IsZero() && !ls.blockTouched(blk) {
		return min(lim, (blk+1)*unitsPerBlock)
	}
	return u + 1
}

// replayPending reports whether a frozen crash epoch has not had its journal
// replayed. The replay goes into that epoch when it is committed and can put
// data in any unit, so until then no unit is taken to read as zero. (An
// epoch is only ever frozen as a crash epoch under the write lock, so a layer
// set that has none never gains one.)
func (ls *layerSet) replayPending() bool {
	for _, e := range ls.frozen {
		if e.crash && e.rp() == nil {
			return true
		}
	}
	return false
}

// blockTouched reports whether any epoch holds a unit of block blk (a
// replayed unit marks its epoch's block too).
func (ls *layerSet) blockTouched(blk int64) bool {
	if ls.active != nil && ls.active.bm.blockTouched(blk) {
		return true
	}
	for _, e := range ls.frozen {
		if e.bm.blockTouched(blk) {
			return true
		}
	}
	return false
}

// readsZero reports whether unit u reads as zeros: zeroed in the epoch that
// holds it, or held by none over a hole in the base.
func (ls *layerSet) readsZero(u int64) bool {
	s := ls.unitSource(u, false)
	if s.zero {
		return true
	}
	return s.ep == nil && ls.base.Blocks[u/unitsPerBlock].IsZero()
}

// blockReader fetches base blocks: L1, then L2 when enabled, then S3.
type blockReader interface {
	readBase(ctx context.Context, sha Sha, blk int64, p []byte, off int64) error
}

// readAt reads p at off through the layer stack.
func (ls *layerSet) readAt(ctx context.Context, br blockReader, p []byte, off int64, skipActive bool) error {
	if !inImage(off, int64(len(p)), ls.base.SizeBytes) {
		return errOutside
	}
	for len(p) > 0 {
		u := off / UnitSize
		src := ls.unitSource(u, skipActive)
		// Extend the run while the next units come from the same source (and,
		// for the base, stay inside the same 1 MiB block).
		end := (u + 1) * UnitSize
		limit := off + int64(len(p))
		blkEnd := (off/BlockSize + 1) * BlockSize
		for end < limit {
			if src.ep == nil && !src.zero && end >= blkEnd {
				break
			}
			if ls.unitSource(end/UnitSize, skipActive) != src {
				break
			}
			end += UnitSize
		}
		if end > limit {
			end = limit
		}
		n := end - off
		seg := p[:n]
		switch {
		case src.zero:
			clear(seg)
		case src.ep != nil:
			if err := src.ep.readUnitsAs(seg, off, ls.commit); err != nil {
				return err
			}
		default:
			blk := off / BlockSize
			if blk >= int64(len(ls.base.Blocks)) {
				clear(seg)
				break
			}
			sha := ls.base.Blocks[blk]
			if sha.IsZero() {
				clear(seg)
			} else if err := br.readBase(ctx, sha, blk, seg, off%BlockSize); err != nil {
				return err
			}
		}
		p = p[n:]
		off += n
	}
	return nil
}

// readUnits reads epoch data as the guest's device has it.
func (e *epoch) readUnits(p []byte, off int64) error { return e.readUnitsAs(p, off, false) }

// readUnitsAs reads epoch data, honouring the journal replay the reader sees
// (replayFor).
func (e *epoch) readUnitsAs(p []byte, off int64, commit bool) error {
	r := e.replayFor(commit)
	if r == nil {
		_, err := e.ovl.ReadAt(p, off)
		return err
	}
	for len(p) > 0 {
		u := off / UnitSize
		in := off % UnitSize
		n := min(int64(len(p)), UnitSize-in)
		if r.Has(u) {
			if err := r.readUnit(u, in, p[:n]); err != nil {
				return err
			}
		} else if _, err := e.ovl.ReadAt(p[:n], off); err != nil {
			return err
		}
		p = p[n:]
		off += n
	}
	return nil
}

// acquire pins the current layer set.
func (m *Mount) acquire() *layerSet {
	for {
		ls := m.ls.Load()
		ls.refs.Add(1)
		if m.ls.Load() == ls {
			return ls
		}
		ls.refs.Add(-1)
	}
}

func (m *Mount) release(ls *layerSet) { ls.refs.Add(-1) }

// publish installs a new layer set and remembers the old one until drained.
// Callers hold m.lsMu.
func (m *Mount) publish(ls *layerSet) {
	old := m.ls.Swap(ls)
	if old != nil {
		m.retired = append(m.retired, old)
	}
}

// drainRetired waits for every retired set to be unpinned, then runs done.
// Runs in the background so a slow cold read never holds up a commit.
func (m *Mount) drainRetired(done func()) {
	m.lsMu.Lock()
	sets := m.retired
	m.retired = nil
	m.lsMu.Unlock()
	go func() {
		deadline := time.Now().Add(10 * time.Minute)
		for _, s := range sets {
			for s.refs.Load() > 0 && time.Now().Before(deadline) {
				time.Sleep(time.Millisecond)
			}
		}
		done()
	}()
}

// view is an ImageView over a pinned layer set.
type view struct {
	ls   *layerSet
	br   blockReader
	skip bool
}

func (v view) ReadAt(ctx context.Context, p []byte, off int64) error {
	return v.ls.readAt(ctx, v.br, p, off, v.skip)
}

func (v view) Size() int64 { return v.ls.base.SizeBytes }
