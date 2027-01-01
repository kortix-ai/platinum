//go:build linux

package vold

import (
	"context"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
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
	// mark: where its journal replay ended (replaymark.go), saved with its
	// image when the commit lands. Set and read by the commit (commitMu).
	mark *volimg.JournalMark
	// unreplayable: the journal replay of this crash epoch failed for good
	// (ErrJournalUnreplayable), the error it failed with. Its commit is not
	// tried again: an epoch cut after it carries its writes (unreplayable.go).
	unreplayable atomic.Pointer[error]
	pause        time.Duration // how long the guest was frozen for it
	sync         time.Duration // the guest sync before the freeze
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
	// firstWrite (a monoclock stamp; the record holds its wall time): the epoch's first write (noteWrite), the age of
	// its oldest unsaved byte. 0: none yet, or unknown (see UnsavedSince).
	firstWrite atomic.Int64
	// firstWriteNoise: the look found only thaw noise, so state.json holds
	// no first write for this epoch; the next write that counts records one.
	firstWriteNoise atomic.Bool
	// ageUnknown: recovered with no record of its first write: its age is
	// the last commit's, the most it could be (see rpoCheck).
	ageUnknown atomic.Bool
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
	// unsure: something of this epoch may have been stored outside its
	// commit's own write (settle.go): opened from an earlier process's state,
	// replayed from another host's, folded from an older epoch, or open when
	// its mount moved to format 2.
	unsure atomic.Bool
	// landed: the epoch's commit landed (or it held nothing), so the base
	// holds it. A fold into the next epoch does not set it.
	landed atomic.Bool
	// users counts the retired layer sets that reference the epoch and may
	// still be pinned by a reader (Mount.publish, layerSet.drain). free is
	// what the mount handed the epoch's files to when it let go of it
	// (release); it runs once, when both are done.
	users atomic.Int64
	free  atomic.Pointer[func()]
	freed atomic.Bool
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
	st, err := f.Stat()
	fresh := err == nil && st.Size() == 0
	if err != nil || st.Size() != size {
		if err := f.Truncate(size); err != nil {
			f.Close()
			return nil, err
		}
	}
	bm, err := openBitmap(bp, size/BlockSize)
	if err != nil {
		f.Close()
		if fresh {
			// A new epoch whose bitmap the disk could not hold: its overlay,
			// which nothing wrote, goes with it.
			_ = os.Remove(op)
		}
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
	files := []struct {
		path string
		f    *os.File
	}{{op, e.ovl}, {bp, e.bm.f}}
	if r := e.rp(); r != nil && r.f != nil {
		files = append(files, struct {
			path string
			f    *os.File
		}{r.path, r.f})
	}
	for _, pf := range files {
		if a, err := pf.f.Stat(); err == nil {
			if b, err := os.Stat(pf.path); err == nil && os.SameFile(a, b) {
				_ = os.Remove(pf.path)
			}
		}
	}
	e.dropJournal(dir)
	e.close()
}

// release hands the epoch's files to fn, which runs in the background once no
// layer set that references the epoch can still be pinned by a reader. The
// caller has published a set without it, so no set gains it again.
func (e *epoch) release(fn func()) {
	e.free.Store(&fn)
	if e.users.Load() == 0 {
		e.runFree()
		return
	}
	time.AfterFunc(epochHeldWarn, func() {
		if !e.freed.Load() {
			log.Printf("[vold] epoch %d released %s ago is still held by %d layer sets a reader pins: its files stay open", e.id, epochHeldWarn, e.users.Load())
		}
	})
}

// epochHeldWarn is how long a released epoch may wait for its readers before
// the wait is logged (a read that never ends keeps its files open).
const epochHeldWarn = 10 * time.Minute

// unuse drops one retired set's hold on the epoch.
func (e *epoch) unuse() {
	if e.users.Add(-1) == 0 && e.free.Load() != nil {
		e.runFree()
	}
}

func (e *epoch) runFree() {
	if e.freed.CompareAndSwap(false, true) {
		go (*e.free.Load())()
	}
}

// releaseEpochs releases every epoch in eps to each, then runs done once each
// has run for all of them.
func releaseEpochs(eps []*epoch, each func(*epoch), done func()) {
	if len(eps) == 0 {
		go done()
		return
	}
	var left atomic.Int64
	left.Store(int64(len(eps)))
	for _, e := range eps {
		e.release(func() {
			each(e)
			if left.Add(-1) == 0 {
				done()
			}
		})
	}
}

// layerSet is an immutable snapshot of a mount's read stack. Readers pin one
// with acquire; publishing a new set never blocks them. An epoch's files
// close only once every set that references it, current or retired at any
// point since, has drained (epoch.users), however many sets were published
// in between.
type layerSet struct {
	active *epoch   // nil for a read-only mount
	frozen []*epoch // newest first
	base   *ImageMap
	// refs: the readers pinning the set, plus setRetired once it is no
	// longer current. One word, so whichever unpin or retire leaves it at
	// exactly setRetired is the one that drains it.
	refs atomic.Int64
	// drained: its epochs no longer count it among their users.
	drained atomic.Bool
	// commit: a commit's own view of its epoch, which a live crash epoch's
	// journal replay is part of. Every other reader (the guest's device)
	// never sees that replay: the units it changed are shielded instead.
	commit bool
}

const setRetired = int64(1) << 62

func (ls *layerSet) epochs() []*epoch {
	if ls.active == nil {
		return ls.frozen
	}
	return append([]*epoch{ls.active}, ls.frozen...)
}

// drain runs once a retired set has no pin left.
func (ls *layerSet) drain() {
	if !ls.drained.CompareAndSwap(false, true) {
		return
	}
	if ls.active != nil {
		ls.active.unuse()
	}
	for _, e := range ls.frozen {
		e.unuse()
	}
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
	if ls.base.At(blk).IsZero() && !ls.blockTouched(blk) {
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
	if blk < ls.base.NBlocks() && !ls.base.At(blk).IsZero() && !ls.blockTouched(blk) {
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
	return s.ep == nil && ls.base.At(u/unitsPerBlock).IsZero()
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
			if blk >= ls.base.NBlocks() {
				clear(seg)
				break
			}
			// A map segment that cannot be fetched fails the read: it is
			// never taken for a hole.
			sha, err := ls.base.AtErr(ctx, blk)
			if err != nil {
				return err
			}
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
		m.release(ls) // it may be the retired set's last pin
	}
}

func (m *Mount) release(ls *layerSet) {
	if ls.refs.Add(-1) == setRetired {
		ls.drain()
	}
}

// publish installs a new layer set. The one it replaces holds its epochs
// (epoch.users) until its last reader unpins it. Callers hold m.lsMu.
func (m *Mount) publish(ls *layerSet) {
	old := m.ls.Swap(ls)
	if old == nil {
		return
	}
	if old.active != nil {
		old.active.users.Add(1)
	}
	for _, e := range old.frozen {
		e.users.Add(1)
	}
	// A pin taken before the swap is counted in refs and drains the set on
	// its release; one taken after fails acquire's check and unpins through
	// release too, so whichever pin goes last drains it.
	if old.refs.Or(setRetired) == 0 {
		old.drain()
	}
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
