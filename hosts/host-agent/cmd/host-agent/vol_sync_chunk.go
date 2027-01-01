package main

// Drive-mode sync, the file copies: head's files reach a live read/write
// mount in chunks (vol_sync.go decides what to copy). Each chunk is staged
// beside its paths, given head's owner, mtime and holes, recorded with vold as
// head's copies, and only then renamed into place, so a sync cut short never
// leaves a copy the mount's next commit takes for its own.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/monoclock"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// volSyncBudget is how long a sync starts new chunks of files. One that runs
// out returns what it applied and names no mounted commit, so the control
// plane sends another at once and that one continues: a big tree lands over
// several syncs instead of none. Each sync first stats every changed path
// and sets every directory's metadata again, so a short budget repeats that
// work so often that a 20k-file tree never finished arriving.
const volSyncBudget = 150 * time.Second

// A chunk of copied files: staged, recorded and renamed into place together.
const (
	volSyncChunkFiles = 300
	volSyncChunkBytes = 256 << 20
)

// volKeepHeldEvery is how often volKeepHeld renews.
var volKeepHeldEvery = vold.MaxHold / 3

// volKeepHeld renews holder's commit hold on a mount (vold caps one at
// MaxHold) until the returned stop, which returns once no renewal can follow
// it. It renews that holder's hold: renewed as another holder, the hold
// outlived the sync that released its own by up to MaxHold, and the mount
// committed nothing meanwhile.
func volKeepHeld(ctx context.Context, c *vold.Client, mountID string, gen int, holder string, held *volHeld) (stop func()) {
	quit, exited := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(exited)
		t := time.NewTicker(volKeepHeldEvery)
		defer t.Stop()
		for {
			select {
			case <-quit:
				return
			case <-ctx.Done():
				return
			case <-t.C:
				at := monoclock.Now()
				if err := c.HoldAs(ctx, mountID, gen, holder, vold.MaxHold); err != nil {
					log.Printf("[host-agent] sync %s: renew commit hold: %v", mountID, err)
				} else {
					held.extend(at, vold.MaxHold)
				}
			}
		}
	}()
	return func() { close(quit); <-exited }
}

// volMountOps serializes what changes the files a live mount's guest sees:
// a drive sync writes into the mounted filesystem, a pull swaps the disk
// under it. A sync that raced a pull (the resume after a stop pulls every
// mount) diffed from the old disk's commit and read the new disk's files
// (head's, which it had not written) as the guest's own newer work, and
// moved each one aside as a conflict copy.
var volMountOps sync.Map // mountID -> *volMountGate

type volMountGate struct {
	mu      sync.Mutex
	waiting atomic.Int32
}

// volMountOp takes mountID's gate, and its apply gate, and returns their
// release.
func volMountOp(mountID string) func() {
	release := volMountOpOnly(mountID)
	unapply := volFileGate(mountID)
	return func() { unapply(); release() }
}

// volMountOpOnly takes mountID's gate without its apply gate: a drive sync
// takes the apply gate itself, only while it reads and writes the guest's
// files, so the change log can apply while the sync waits on its merge.
func volMountOpOnly(mountID string) func() {
	v, _ := volMountOps.LoadOrStore(mountID, &volMountGate{})
	gt := v.(*volMountGate)
	gt.waiting.Add(1)
	gt.mu.Lock()
	gt.waiting.Add(-1)
	return gt.mu.Unlock
}

// volFileGates serialize what writes into a live mount's files: a sync's
// apply phase, a change-log apply (vol_logapply.go), and (through
// volMountOp) a pull or an unmount. Always taken after the mount gate.
//
// A change-log apply takes the gate with priority (volFileGateLog) and keeps
// it across its batches only while they follow one another (volLogGate), and
// a sync lets a waiting one go between any two of its steps
// (volFileGateYield): a fresh edit waits for one step of a sync, not for a
// phase of it.
var volFileGates sync.Map // mountID -> *volFileGateT

type volFileGateT struct {
	mu        sync.Mutex
	cond      sync.Cond
	held      bool
	logWait   int  // change-log applies waiting
	otherWait int  // others waiting (a sync, a pull, an unmount; a yield)
	logOnly   bool // a holder yielded: only a change-log apply may take it
	otherTurn bool // a change-log run let go for the others: it waits for one of them
	// touched: while a sync works on the mount, the paths change-log
	// batches wrote or removed since it began (volLogTrack).
	touched *volTouched
	// logCur: the paths the change-log batches holding the gate reported,
	// until it is released.
	logCur []string
}

func volFileGateOf(mountID string) *volFileGateT {
	if v, ok := volFileGates.Load(mountID); ok {
		return v.(*volFileGateT)
	}
	g := &volFileGateT{}
	g.cond.L = &g.mu
	v, _ := volFileGates.LoadOrStore(mountID, g)
	return v.(*volFileGateT)
}

func (g *volFileGateT) lock(log bool) {
	g.mu.Lock()
	if log {
		g.logWait++
	} else {
		g.otherWait++
	}
	for g.held || (g.logOnly && !log) || (g.otherTurn && log) {
		g.cond.Wait()
	}
	if log {
		g.logWait--
	} else {
		g.otherWait--
		g.otherTurn = false
	}
	g.held, g.logOnly = true, false
	g.mu.Unlock()
}

func (g *volFileGateT) unlock() {
	g.mu.Lock()
	g.held, g.logCur = false, nil
	g.mu.Unlock()
	g.cond.Broadcast()
}

// unlockForOthers releases a change-log run's hold so that one of those
// waiting (a sync, a pull) goes before the run's next batch.
func (g *volFileGateT) unlockForOthers() {
	g.mu.Lock()
	g.held, g.logCur = false, nil
	if g.otherWait > 0 {
		g.otherTurn = true
	}
	g.mu.Unlock()
	g.cond.Broadcast()
}

// waiters: change-log batches waiting for the gate.
func (g *volFileGateT) waiters() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.logWait
}

// othersWaiting: someone other than the change log waits for the gate.
func (g *volFileGateT) othersWaiting() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.otherWait > 0
}

// volFileGate takes mountID's file gate and returns its release.
func volFileGate(mountID string) func() {
	g := volFileGateOf(mountID)
	g.lock(false)
	return g.unlock
}

// volFileGateLog takes the file gate for one change-log batch.
func volFileGateLog(mountID string) func() {
	g := volFileGateOf(mountID)
	g.lock(true)
	return g.unlock
}

// volFileGateYield, called holding the gate between two steps that need
// nothing kept across them, lets a change-log batch already waiting go
// first, and returns holding the gate again. What the holder learned of the
// guest's files before may be stale after it: its guarded renames and
// removals compare against the guest's own stat, so a version a batch wrote
// meanwhile stays (and volFreshItems and volLogTrack keep such a path out of
// the holder's records). It reports whether a batch went.
func volFileGateYield(mountID string) bool {
	g := volFileGateOf(mountID)
	g.mu.Lock()
	if g.logWait == 0 {
		g.mu.Unlock()
		return false
	}
	g.held, g.logOnly = false, true
	g.otherWait++
	g.cond.Broadcast()
	for g.held || g.logOnly {
		g.cond.Wait()
	}
	g.otherWait--
	g.held, g.otherTurn = true, false
	g.mu.Unlock()
	return true
}

// volTouched is what change-log batches wrote, removed, moved or made in a
// mount while one sync works on it: the sync leaves those paths alone
// (volLogTrack).
type volTouched struct {
	paths map[string]bool // the paths themselves
	under map[string]bool // their folders
}

// volLogTrack starts recording the paths change-log batches touch in
// mountID, for a sync that read the guest (or the log's records) before it
// took the file gate, or that yields it. Every batch reports its paths under
// the gate before it changes anything, so a path the sync saw before a batch
// changed it is in the set by the time the sync holds the gate again. The
// returned has reports a path the log touched, one of its folders, or one
// under it; some, that the log touched anything; stop ends the recording.
func volLogTrack(mountID string) (has func(p string) bool, some func() bool, stop func()) {
	g := volFileGateOf(mountID)
	t := &volTouched{paths: map[string]bool{}, under: map[string]bool{}}
	g.mu.Lock()
	g.touched = t
	// A batch holding the gate now may be half way through its paths.
	t.add(g.logCur)
	g.mu.Unlock()
	has = func(p string) bool {
		g.mu.Lock()
		defer g.mu.Unlock()
		if len(t.paths) == 0 {
			return false
		}
		if t.paths[p] || t.under[p] {
			return true
		}
		for d := volimg.ParentOf(p); d != ""; d = volimg.ParentOf(d) {
			if t.paths[d] {
				return true
			}
		}
		return false
	}
	some = func() bool {
		g.mu.Lock()
		defer g.mu.Unlock()
		return len(t.paths) > 0
	}
	stop = func() {
		g.mu.Lock()
		if g.touched == t {
			g.touched = nil
		}
		g.mu.Unlock()
	}
	return has, some, stop
}

// volLogTrackExact is volLogTrack for a read-only view's catch-up: it tells
// only whether a batch changed exactly path p (a file it wrote or removed),
// not one of p's folders, since a view's catch-up records nothing per path
// and must not leave a file behind for a batch that only made its folder.
func volLogTrackExact(mountID string) (has func(p string) bool, stop func()) {
	g := volFileGateOf(mountID)
	t := &volTouched{paths: map[string]bool{}, under: map[string]bool{}}
	g.mu.Lock()
	g.touched = t
	t.add(g.logCur)
	g.mu.Unlock()
	has = func(p string) bool {
		g.mu.Lock()
		defer g.mu.Unlock()
		return t.paths[p]
	}
	stop = func() {
		g.mu.Lock()
		if g.touched == t {
			g.touched = nil
		}
		g.mu.Unlock()
	}
	return has, stop
}

// volLogTouch reports the paths a change-log batch is about to change in
// mountID to the sync tracking it, if any. Called holding the file gate.
func volLogTouch(mountID string, paths []string) {
	g := volFileGateOf(mountID)
	g.mu.Lock()
	defer g.mu.Unlock()
	g.logCur = append(g.logCur, paths...)
	if g.touched != nil {
		g.touched.add(paths)
	}
}

func (t *volTouched) add(paths []string) {
	for _, p := range paths {
		if p == "" {
			continue
		}
		t.paths[p] = true
		for d := volimg.ParentOf(p); d != ""; d = volimg.ParentOf(d) {
			t.under[d] = true
		}
	}
}

// volSyncYieldEvery: a sync's guest calls between two yields of its file
// gate outside the staged chunks (folder removals, folder metadata).
const volSyncYieldEvery = 16

// volFamsUntouched drops the SQLite databases a member of which the change
// log touched (touched counts them).
func volFamsUntouched(fams []*volSQLiteFam, touched func(string) bool) []*volSQLiteFam {
	return slices.DeleteFunc(fams, func(f *volSQLiteFam) bool {
		hit, mem := false, volimg.SQLiteMembers(f.key)
		for _, p := range mem[:3] {
			if touched(p) {
				hit = true
			}
		}
		return hit
	})
}

// volFreshItems keeps the staged items whose path the guest still holds as
// the sync saw it (their expect), against now, a statAll of their paths. A
// change-log batch that ran on a yield may have put a copy of its own there:
// left in, the sync recorded its adoption over the batch's record (one per
// path) before its rename was refused, so the batch's copy, still in place,
// matched no record and was committed as this mount's own write. Under a
// tree the writer had since moved away, the merge then brought the tree
// back.
func volFreshItems(items []volStageItem, now map[string]volLocal) (fresh []volStageItem, stale int) {
	for _, it := range items {
		l := now[it.path]
		cur := "MISSING"
		if l.exists {
			cur = l.guard() // "" (the per-file stat answered): unknown, kept back
		}
		if cur != it.expect {
			stale++
			continue
		}
		fresh = append(fresh, it)
	}
	return fresh, stale
}

// volMountOpWithin takes mountID's gate for a stop, giving up after d (ok
// false). Wanting the gate already makes a running sync stop at its next
// chunk; a sync still holding it after cutAfter is cancelled (volCutSync), so
// a long step (a 20k-file stat, a merge wait) does not hold the stop.
func volMountOpWithin(mountID string, d, cutAfter time.Duration) (release func(), ok bool) {
	v, _ := volMountOps.LoadOrStore(mountID, &volMountGate{})
	gt := v.(*volMountGate)
	gt.waiting.Add(1)
	defer gt.waiting.Add(-1)
	start, cut := time.Now(), false
	for {
		if gt.mu.TryLock() {
			return gt.mu.Unlock, true
		}
		el := time.Since(start)
		if el > d {
			return nil, false
		}
		if !cut && el > cutAfter {
			cut = true
			volCutSync(mountID)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// volPullGates mark a pull between its guest unmount and remount, per mount:
// a stop must never snapshot that window (vol_attach.go).
var volPullGates sync.Map // mountID -> *sync.Mutex

func volPullGate(mountID string) *sync.Mutex {
	v, _ := volPullGates.LoadOrStore(mountID, &sync.Mutex{})
	return v.(*sync.Mutex)
}

// volPullGateWithin takes mountID's pull gate, giving up after d (ok false).
func volPullGateWithin(mountID string, d time.Duration) (release func(), ok bool) {
	mu := volPullGate(mountID)
	for end := time.Now().Add(d); ; {
		if mu.TryLock() {
			return mu.Unlock, true
		}
		if time.Now().After(end) {
			return nil, false
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// volMountOpWanted reports someone waiting for mountID's gate: a sync stops
// between chunks and lets it go first.
func volMountOpWanted(mountID string) bool {
	v, ok := volMountOps.Load(mountID)
	return ok && v.(*volMountGate).waiting.Load() > 0
}

// volStageItem is a file of head the sync copies in through a temp file.
type volStageItem struct {
	path   string
	e      *volimg.Entry
	expect string // the guarded batch's expect (volGuardOp)
}

// volChunkCounts are the files of a chunk: applied, kept (the guest's own
// version stays) and to be tried again (volSwapAnswer.again).
type volChunkCounts struct{ applied, kept, again int }

// volStagedTmps are, per mount, the temp files a sync staged and has not
// yet renamed or removed (guest-absolute). A sync that died with some (the
// VM stopped under it) has the next one remove them.
var (
	volStagedMu   sync.Mutex
	volStagedTmps = map[string]map[string]bool{}
)

func volNoteStaged(mountID string, tmps []string, add bool) {
	volStagedMu.Lock()
	defer volStagedMu.Unlock()
	set := volStagedTmps[mountID]
	if add && set == nil {
		set = map[string]bool{}
		volStagedTmps[mountID] = set
	}
	for _, t := range tmps {
		if add {
			set[t] = true
		} else {
			delete(set, t)
		}
	}
	if len(set) == 0 {
		delete(volStagedTmps, mountID)
	}
	var list []string
	for t := range set {
		list = append(list, t)
	}
	volSaveSyncState(mountID, "staged", len(list), list)
}

// The staged temp files and unreported adoptions of a mount are kept on
// disk too: a host agent killed mid-sync came back without them, so the
// temp files stayed visible in the guest for good (and kept the directories
// holding them from being removed), and the copies read as the mount's own.
func volSyncStatePath(mountID, kind string) string {
	return filepath.Join(dataRoot, "vol-sync", mountID+"."+kind+".json")
}

func volSaveSyncState(mountID, kind string, n int, v any) {
	p := volSyncStatePath(mountID, kind)
	if n == 0 {
		_ = os.Remove(p)
		return
	}
	b, err := json.Marshal(v)
	if err == nil {
		if err = os.MkdirAll(filepath.Dir(p), 0o700); err == nil {
			tmp := p + ".tmp"
			if err = os.WriteFile(tmp, b, 0o600); err == nil {
				err = os.Rename(tmp, p)
			}
		}
	}
	if err != nil {
		log.Printf("[host-agent] sync %s: save %s: %v", mountID, kind, err)
	}
}

// volLoadSyncState brings back what an earlier host agent left for a mount.
func volLoadSyncState(mountID string) {
	if b, err := os.ReadFile(volSyncStatePath(mountID, "staged")); err == nil {
		var tmps []string
		if json.Unmarshal(b, &tmps) == nil && len(tmps) > 0 {
			volNoteStaged(mountID, tmps, true)
		}
	}
	if b, err := os.ReadFile(volSyncStatePath(mountID, "adopting")); err == nil {
		var entries []vold.AdoptEntry
		if json.Unmarshal(b, &entries) == nil && len(entries) > 0 {
			volAdoptingMu.Lock()
			if len(volAdopting[mountID]) == 0 {
				volAdopting[mountID] = entries
			}
			volAdoptingMu.Unlock()
		}
	}
}

// volAdopting are, per mount, the adoption records of a chunk whose renames
// did not report back: a stop froze the guest mid-batch, and the batch may
// still rename once the memory image resumes, on a mount generation vold
// reopened without them. The next sync or pull of the mount records them
// again before it commits; one whose file never got the copy matches
// nothing.
var (
	volAdoptingMu sync.Mutex
	volAdopting   = map[string][]vold.AdoptEntry{}
)

func volNoteAdopting(mountID string, entries []vold.AdoptEntry, add bool) {
	volAdoptingMu.Lock()
	defer volAdoptingMu.Unlock()
	if add {
		volAdopting[mountID] = append(volAdopting[mountID], entries...)
	} else {
		delete(volAdopting, mountID)
	}
	volSaveSyncState(mountID, "adopting", len(volAdopting[mountID]), volAdopting[mountID])
}

// volPlaced tells vold which recorded copies are now in place (their
// renames reported back). Only a placed copy the guest no longer has is
// carried as a removal by the next commit (vold AdoptEntry.PlacedAt); a copy
// left unreported is never carried, so a failure here only costs that.
func volPlaced(ctx context.Context, c *vold.Client, mountID string, gen int, entries []vold.AdoptEntry) {
	if len(entries) == 0 {
		return
	}
	if err := c.Placed(ctx, mountID, gen, entries); err != nil {
		log.Printf("[host-agent] %s: report %d copies in place: %v", mountID, len(entries), err)
	}
}

// volReadopt records a mount's unreported adoptions again, on gen.
func volReadopt(ctx context.Context, c *vold.Client, mountID string, gen int) {
	volAdoptingMu.Lock()
	entries := volAdopting[mountID]
	volAdoptingMu.Unlock()
	if len(entries) == 0 {
		return
	}
	if err := c.Adopt(ctx, mountID, gen, entries); err != nil {
		log.Printf("[host-agent] sync %s: record %d unreported copies again: %v", mountID, len(entries), err)
		return
	}
	volNoteAdopting(mountID, nil, false)
}

// dropStaged removes what an earlier sync of the mount left staged.
func (g volGuestFS) dropStaged(ctx context.Context, mountID string) {
	volStagedMu.Lock()
	var tmps []string
	for t := range volStagedTmps[mountID] {
		tmps = append(tmps, t)
	}
	volStagedMu.Unlock()
	if len(tmps) > 0 && g.rmAbs(ctx, tmps) == nil {
		volNoteStaged(mountID, tmps, false)
	}
}

// rmAbs removes guest-absolute paths, a batch per exec.
func (g volGuestFS) rmAbs(ctx context.Context, abs []string) error {
	for i := 0; i < len(abs); i += 400 {
		if err := g.exec(ctx, append([]string{"rm", "-f", "--"}, abs[i:min(i+400, len(abs))]...)...); err != nil {
			return err
		}
	}
	return nil
}

// volFromHead names to vold the blocks of img under e before a copy of e is
// written into the mount (vold.Mount.FromHead), so the mount's commit checks
// storage for them before it uploads them. Only a file of a block or more
// (a smaller one shares its blocks with other data), and only on a mount that
// stores whole blocks: a chunked one dedups through the chunk catalog. A
// daemon that cannot take the names costs uploads, never the copy.
func volFromHead(ctx context.Context, c *vold.Client, mi vold.MountInfo, img *volimg.ImageMap, e *volimg.Entry) {
	if c == nil || img == nil || e.Size < volimg.BlockSize || mi.Policy.Format >= vold.FormatChunked {
		return
	}
	var shas []string
	last := int64(-1)
	for _, x := range e.Extents {
		if x.Len == 0 {
			continue
		}
		for blk := int64(x.ImageOff / volimg.BlockSize); blk <= int64((x.ImageOff+x.Len-1)/volimg.BlockSize); blk++ {
			if sha, ok := img.BlockSHA(blk); ok && blk != last {
				shas = append(shas, sha.String())
			}
			last = blk
		}
	}
	if len(shas) > 0 {
		_ = c.FromHead(ctx, mi.MountID, mi.Generation, shas)
	}
}

// applyChunk copies one chunk of files: stage each beside its path, set its
// owner and times, record the copies with vold, then rename them into place
// with the guarded batch. Temp files it leaves on a failure are removed.
func (g volGuestFS) applyChunk(ctx context.Context, c *vold.Client, mi vold.MountInfo, items []volStageItem,
	read func(e *volimg.Entry, w io.Writer) error, done map[string]volSyncedFile) (volChunkCounts, error) {
	var n volChunkCounts
	tmps := make([]string, len(items))
	for i, it := range items {
		tmps[i] = volimg.Join(volimg.ParentOf(it.path), fmt.Sprintf(".pt-repl.sync%x%04x.tmp", time.Now().UnixNano(), i&0xffff))
	}
	abs := make([]string, len(tmps))
	for i, t := range tmps {
		abs[i] = g.abs(t)
	}
	volNoteStaged(mi.MountID, abs, true)
	// cleanup removes the chunk's temp files, and forgets them only once that
	// worked: a record left behind has the next sync or change-log batch of
	// the mount remove them (dropStaged). keep: forget none even then. A
	// stage call that failed on this side (a timeout, a cancel) may still be
	// running in the guest, which creates the rest of its temp files from
	// bytes already sent, after this rm.
	cleanup := func(keep bool, which []string) {
		rctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		if err := g.rmAbs(rctx, which); err != nil {
			log.Printf("[host-agent] %s: remove %d staged temp files: %v (the next sync removes them)", mi.MountID, len(which), err)
			return
		}
		if !keep {
			volNoteStaged(mi.MountID, which, false)
		}
	}

	stageErrors := make([]string, len(items))
	batched := g.batchStage && volStageBatchable(items)
	if batched {
		// One call stages the whole chunk, owner, mode and mtime included
		// (a guest agent with vol1.stage). Any failed metadata blocks the
		// chunk so the sync cannot report head applied without that file.
		res, err := g.stageFiles(ctx, abs, items, read)
		if err != nil {
			cleanup(true, abs)
			return n, err
		}
		stageErrors = res
	} else {
		// Stage, a few at a time: each is one round trip to the guest agent.
		errs := make([]error, len(items))
		sem := make(chan struct{}, 8)
		var wg sync.WaitGroup
		for i := range items {
			wg.Add(1)
			sem <- struct{}{}
			go func() {
				defer func() { <-sem; wg.Done() }()
				e := items[i].e
				if g.batchStage {
					// Large files still use native metadata, one streamed file
					// per call, without widening the small-file batch limits.
					var res []string
					res, errs[i] = g.stageFiles(ctx, abs[i:i+1], items[i:i+1], read)
					if errs[i] == nil {
						stageErrors[i] = res[0]
					}
				} else {
					errs[i] = g.stageAt(ctx, tmps[i], e, func(w io.Writer) error { return read(e, w) })
				}
			}()
		}
		wg.Wait()
		for _, err := range errs {
			if err != nil {
				cleanup(true, abs)
				return n, err
			}
		}
	}
	for i, e := range stageErrors {
		if e != "" {
			cleanup(false, abs)
			return n, fmt.Errorf("sync: stage %s: %s", items[i].path, e)
		}
	}
	ids, err := g.prepStaged(ctx, abs, items, g.batchStage)
	if err != nil {
		cleanup(false, abs)
		return n, err
	}

	// Recorded before the renames: a copy renamed into place has exactly
	// the size and mtime of its temp file, and an entry whose path never
	// got the copy matches nothing there.
	var ops []volChunkOp
	var adopt []vold.AdoptEntry
	var opItem []int
	for i, it := range items {
		id, ok := ids[abs[i]]
		if !ok {
			n.kept++
			continue
		}
		size, mtimeMs, ino, ok := volParseStatLine(id)
		if !ok {
			n.kept++
			continue
		}
		ae := vold.AdoptEntry{Path: it.path, Vid: volimg.VidString(it.e.Vid), Size: size, MtimeMs: mtimeMs, Ino: ino}
		if g.logApplied {
			ae.LogAt = time.Now().UnixMilli()
		}
		adopt = append(adopt, ae)
		ops = append(ops, volChunkOp{path: g.abs(it.path), tmp: abs[i], id: id, expect: it.expect})
		opItem = append(opItem, i)
	}
	if g.stepHold != nil {
		release, err := g.stepHold(ctx)
		if err != nil {
			cleanup(false, abs)
			return n, err
		}
		defer release()
	}
	if g.record != nil {
		if err := g.record(adopt); err != nil {
			cleanup(false, abs)
			return n, fmt.Errorf("sync: record: %w", err)
		}
	} else {
		if len(adopt) > 0 {
			if err := c.Adopt(ctx, mi.MountID, mi.Generation, adopt); err != nil {
				cleanup(false, abs)
				return n, fmt.Errorf("sync: adopt: %w", err)
			}
		}
		volNoteAdopting(mi.MountID, adopt, true)
	}
	res, err := g.renameChunk(ctx, ops)
	if err != nil {
		cleanup(false, abs)
		return n, err
	}
	if g.record == nil {
		volNoteAdopting(mi.MountID, adopt, false)
	}
	// Renamed, or removed by the batch. The temp files of the files left
	// out of it (no stat came back) are removed below, and forgotten only
	// once they are.
	batch := make([]string, len(ops))
	for k, o := range ops {
		batch[k] = o.tmp
	}
	volNoteStaged(mi.MountID, batch, false)
	var placed []vold.AdoptEntry
	for k, r := range res {
		if !r.done {
			if r.again {
				n.again++
			} else {
				n.kept++ // the guest changed the path meanwhile: its version stays
			}
			continue
		}
		n.applied++
		if r.ctimeNs != volSwapTouched {
			done[items[opItem[k]].path] = volSyncedFile{vid: items[opItem[k]].e.Vid, raw: ops[k].id}
		}
		pl := adopt[k]
		pl.CtimeNs = r.ctimeNs
		placed = append(placed, pl)
	}
	if g.record == nil {
		volPlaced(ctx, c, mi.MountID, mi.Generation, placed)
	}
	if len(ops) < len(items) {
		// The temp files whose stat did not come back.
		inBatch := make(map[string]bool, len(ops))
		for _, o := range ops {
			inBatch[o.tmp] = true
		}
		var rest []string
		for _, a := range abs {
			if !inBatch[a] {
				rest = append(rest, a)
			}
		}
		cleanup(false, rest)
	}
	return n, nil
}

// stageAt writes head's content for a file to tmp, a temp file beside it
// under a name every merge, sync and index ignores (volimg.IsTransient).
// Owner and times are set by prepStaged, for the whole chunk at once.
func (g volGuestFS) stageAt(ctx context.Context, tmp string, e *volimg.Entry, body func(io.Writer) error) error {
	timeout := 30*time.Second + time.Duration(e.Size/(8<<20))*time.Second
	r, err := g.call(ctx, volGuestFileReq{Op: g.stageOp(), Path: g.abs(tmp), Size: int64(e.Size), Mode: volGuestMode(e.Mode)}, body, timeout)
	if err != nil {
		return err
	}
	if !r.OK {
		return fmt.Errorf("guest write %s: %s", tmp, r.Error)
	}
	return nil
}

// volChunkOp renames a staged copy over its path (guest-absolute paths).
type volChunkOp struct {
	path, tmp string
	id        string // tmp's stat line, from prepStaged
	expect    string // path's stat line the sync decided on, MISSING: absent
}

// volChunkScript renames a chunk's staged copies into place: "path tmp id
// expect" per file. Each rename happens only while path is still expect (its
// stat line with the ctime: volLocal.guard), a few microseconds before it; otherwise the copy is dropped and the guest's
// newer version left alone. One line per file: OK or KEPT. A path expected
// absent is tested with the shell's own test, not a stat process: a big
// sync is mostly new files, and a process per check was most of its time.
// Then one stat of every copy renamed, "C|inode|ctime" each: the rename
// moved the ctime the copy's record is matched by (AdoptEntry.CtimeNs).
const volChunkScript = `
st() { stat -c '%s|%i|%F|%y|%z' -- "$1" 2>/dev/null || echo MISSING; }
n=$(($# / 4))
while [ $n -gt 0 ]; do
  n=$((n - 1)); t=$1; tmp=$2; exp=$4; shift 4
  if [ ! -f "$tmp" ]; then echo KEPT; continue; fi
  if [ "$exp" = MISSING ] && [ ! -e "$t" ] && [ ! -L "$t" ]; then cur=MISSING; else cur=$(st "$t"); fi
  if [ "$cur" = "$exp" ] && mv -f -- "$tmp" "$t"; then echo OK; set -- "$@" "$t"; else rm -f -- "$tmp"; echo KEPT; fi
done
[ $# -eq 0 ] || stat -c 'C|%i|%z' -- "$@" 2>/dev/null || true`

// volChunkAnswers parses volChunkScript's output for ops: whether each copy
// was renamed into place and, for one that was, its ctime there (0 when no
// stat of it came back).
func volChunkAnswers(stdout string, ops []volChunkOp) ([]bool, []int64, bool) {
	lines := strings.Split(strings.TrimRight(stdout, "\n"), "\n")
	if len(lines) < len(ops) {
		return nil, nil, false
	}
	ok := make([]bool, len(ops))
	for k := range ops {
		switch lines[k] {
		case "OK":
			ok[k] = true
		case "KEPT":
		default:
			return nil, nil, false
		}
	}
	byIno := map[uint64]int64{}
	for _, l := range lines[len(ops):] {
		f := strings.SplitN(l, "|", 3)
		if len(f) != 3 || f[0] != "C" {
			return nil, nil, false
		}
		ino, ierr := strconv.ParseUint(f[1], 10, 64)
		ct, perr := time.Parse("2006-01-02 15:04:05.999999999 -0700", f[2])
		if ierr == nil && perr == nil {
			byIno[ino] = ct.UnixNano()
		}
	}
	ctimes := make([]int64, len(ops))
	for k, o := range ops {
		// A rename keeps the inode the staged copy had (its stat line).
		if _, _, ino, sok := volParseStatLine(o.id); ok[k] && sok && ino != 0 {
			ctimes[k] = byIno[ino]
		}
	}
	return ok, ctimes, true
}

// renameChunk puts a chunk's staged copies in place: swap_files, or where
// that is not to be had volChunkScript, 300 files per exec at most.
func (g volGuestFS) renameChunk(ctx context.Context, ops []volChunkOp) ([]volSwapAnswer, error) {
	if g.swap {
		if out, err := g.swapChunk(ctx, ops); !errors.Is(err, errVolNoSwap) {
			return out, err
		}
	}
	out := make([]volSwapAnswer, 0, len(ops))
	for i := 0; i < len(ops); i += volSyncChunkFiles {
		part := ops[i:min(i+volSyncChunkFiles, len(ops))]
		args := []string{"sh", "-c", volChunkScript, "sh"}
		for _, o := range part {
			args = append(args, o.path, o.tmp, o.id, o.expect)
		}
		r, err := g.call(ctx, volGuestFileReq{Op: "exec", Cmd: args, TimeoutMs: 60_000}, nil, 65*time.Second)
		if err != nil {
			return nil, err
		}
		ok, cts, parsed := volChunkAnswers(r.Stdout, part)
		if r.ExitCode != 0 || !parsed {
			return nil, fmt.Errorf("guest sync batch: exit %d, %d answers for %d: %s", r.ExitCode, strings.Count(r.Stdout, "\n"), len(part), strings.TrimSpace(r.Stderr))
		}
		for k := range part {
			out = append(out, volSwapAnswer{done: ok[k], ctimeNs: cts[k]})
		}
	}
	return out, nil
}

// setMeta gives a file written in place head's owner and mtime.
func (g volGuestFS) setMeta(ctx context.Context, p string, e *volimg.Entry) error {
	if err := g.chown(ctx, p, e); err != nil {
		return err
	}
	tn, ts := volTouchTimes(e.MtimeNs)
	return g.exec(ctx, "sh", "-c", `touch -m -d "$1" -- "$3" 2>/dev/null || touch -m -d "$2" -- "$3" 2>/dev/null; exit 0`, "sh", tn, ts, g.abs(p))
}

// volSyncLeftovers finishes what an earlier sync of the mount left: the temp
// files it staged and its copies whose rename batch never reported back.
func volSyncLeftovers(ctx context.Context, c *vold.Client, sandboxID string, mi vold.MountInfo) {
	volLoadSyncState(mi.MountID)
	g := volGuestFS{sandboxID: sandboxID, mountID: mi.MountID, root: mi.MountPath}
	g.dropStaged(ctx, mi.MountID)
	volSweepTempsDue(ctx, g, mi.MountID, mi.Generation)
	volReadopt(ctx, c, mi.MountID, mi.Generation)
}

// volTempSweepScript removes every temp file a drive sync, a change-log
// batch or a read-only view's catch-up names (".pt-repl.sync*.tmp",
// ".pt-repl.view*.tmp") under a mount, and prints each, with a NUL after it:
// a name can have a newline. The guest agent's
// own atomic-replace temp files (".pt-repl.<hex>.<hex>.tmp") go once they are
// an hour old: a younger one may be a replace in flight, an older one is what
// a VM that was cut off left. A name swap_files gives a file it takes from its
// path (".pt-keep.*") is printed too, never removed.
const volTempSweepScript = `find "$1" -xdev -type f \( -name '.pt-keep.*' -print0 -o \( -name '.pt-repl.sync*.tmp' -o -name '.pt-repl.view*.tmp' \) -print0 -exec rm -f -- {} + \) 2>/dev/null
find "$1" -xdev -type f -name '.pt-repl.*.tmp' -mmin +60 -print0 -exec rm -f -- {} + 2>/dev/null
exit 0`

// volTempSweepEvery: how often a mount's tree is searched for orphaned temp
// files, besides the first sync of each mount generation in a host agent's
// life. The record of staged temp files (volStagedTmps) is what normally
// removes them; the search catches the ones it lost: a process that died
// before it saved one, a guest that created one after the host gave up on
// its call, a view's catch-up (whose temp files are never on record).
const volTempSweepEvery = 2 * time.Minute

var volTempSwept sync.Map // mountID -> volSweepMark

type volSweepMark struct {
	gen int
	at  time.Time
}

// volSweepTempsDue runs volSweepTemps on g's tree when it is due. Called
// with the mount's gates held, so no temp file of this process is in
// flight there.
func volSweepTempsDue(ctx context.Context, g volGuestFS, mountID string, gen int) {
	if v, ok := volTempSwept.Load(mountID); ok {
		if m := v.(volSweepMark); m.gen == gen && time.Since(m.at) < volTempSweepEvery {
			return
		}
	}
	n, kept, err := g.sweepTemps(ctx)
	if err != nil {
		log.Printf("[host-agent] %s: search for orphaned temp files: %v", mountID, err)
		return
	}
	if len(kept) > 0 && g.mountID != "" { // a view, which names none, has what head has
		if err := g.settle(ctx, kept); err != nil {
			log.Printf("[host-agent] %s: %d files an unfinished swap left: %v", mountID, len(kept), err)
			return
		}
	}
	volTempSwept.Store(mountID, volSweepMark{gen: gen, at: time.Now()})
	if n > 0 {
		log.Printf("[host-agent] %s: removed %d orphaned sync temp files", mountID, n)
	}
}

// sweepTemps removes the orphaned sync temp files under g's root. It reports
// how many there were, and the files an unfinished swap_files left there.
func (g volGuestFS) sweepTemps(ctx context.Context) (n int, kept []volSwapReq, err error) {
	r, err := g.call(ctx, volGuestFileReq{Op: "exec", Cmd: []string{"sh", "-c", volTempSweepScript, "sh", g.root}, TimeoutMs: 60_000}, nil, 65*time.Second)
	if err != nil {
		return 0, nil, err
	}
	if r.ExitCode != 0 {
		return 0, nil, fmt.Errorf("exit %d: %s", r.ExitCode, strings.TrimSpace(r.Stderr))
	}
	for _, p := range strings.Split(r.Stdout, "\x00") {
		if strings.HasPrefix(volimg.BaseOf(p), ".pt-keep.") {
			kept = append(kept, volSwapReq{Path: p, Kept: true})
		} else if p != "" {
			n++
		}
	}
	return n, kept, nil
}

// volPrepScript gives staged files head's metadata, then stats them all.
// Its arguments are groups of "file sparse owner mode mtime
// mtime-in-seconds", then "--" and the files again:
//
//   - sparse=1: head stores the file with holes; the zeros the copy wrote
//     are punched back out (util-linux fallocate; skipped where missing).
//   - owner "uid:gid", or "-" to leave the agent's root.
//   - mode, octal: the agent created the file under its umask. After the
//     owner (a chown clears setuid and setgid).
//   - the mtime as "@sec.nsec", with "@sec" for a touch that takes no
//     fraction (busybox). Written last: the other two move it.
//
// One line per file that exists: "size|ino|type|mtime|path".
const volPrepScript = `
while [ "$1" != -- ]; do
  f=$1; sp=$2; own=$3; mode=$4; tn=$5; ts=$6; shift 6
  [ "$sp" = 1 ] && fallocate -d -- "$f" 2>/dev/null
  [ "$own" = - ] || chown -h -- "$own" "$f" 2>/dev/null
  chmod -- "$mode" "$f" 2>/dev/null
  touch -m -d "$tn" -- "$f" 2>/dev/null || touch -m -d "$ts" -- "$f" 2>/dev/null
done
shift
stat -c '%s|%i|%F|%y|%n' -- "$@" 2>/dev/null
exit 0`

// prepStaged sets the staged files' owner, mtime and holes to head's, and
// returns each one's stat line (the guarded batch's format), by
// guest-absolute path. A file missing from the answer did not stage.
//
// metaDone: stage_files already set owner, mode and nonzero mtime. Epoch
// zero still needs touch: the native verb treats zero as an omitted mtime.
func (g volGuestFS) prepStaged(ctx context.Context, abs []string, items []volStageItem, metaDone bool) (map[string]string, error) {
	args := []string{"sh", "-c", volPrepScript, "sh"}
	for i, it := range items {
		if metaDone && it.e.MtimeNs != 0 {
			continue
		}
		sparse := "0"
		var data uint64
		for _, x := range it.e.Extents {
			data += x.Len
		}
		if data < it.e.Size {
			sparse = "1"
		}
		own := "-"
		if it.e.UID != 0 || it.e.GID != 0 {
			own = fmt.Sprintf("%d:%d", it.e.UID, it.e.GID)
		}
		mode := volGuestMode(it.e.Mode)
		if mode == 0 {
			mode = 0o644 // replace_file's own default
		}
		tn, ts := volTouchTimes(it.e.MtimeNs)
		args = append(args, abs[i], sparse, own, fmt.Sprintf("%o", mode), tn, ts)
	}
	args = append(args, "--")
	args = append(args, abs...)
	r, err := g.call(ctx, volGuestFileReq{Op: "exec", Cmd: args, TimeoutMs: 60_000}, nil, 65*time.Second)
	if err != nil {
		return nil, err
	}
	if r.ExitCode != 0 {
		return nil, fmt.Errorf("guest sync prep: exit %d: %s", r.ExitCode, strings.TrimSpace(r.Stderr))
	}
	out := volNamedStats(r.Stdout, abs)
	if metaDone {
		for i, it := range items {
			raw, ok := out[abs[i]]
			if !ok {
				return nil, fmt.Errorf("guest sync prep %s: staged file stat missing", it.path)
			}
			if _, _, _, ok := volParseStatLine(raw); !ok {
				return nil, fmt.Errorf("guest sync prep %s: invalid staged file stat", it.path)
			}
			f := strings.SplitN(raw, "|", 4)
			mt, err := time.Parse("2006-01-02 15:04:05.999999999 -0700", f[3])
			if err != nil || mt.UnixNano() != it.e.MtimeNs {
				return nil, fmt.Errorf("guest sync prep %s: mtime does not match head", it.path)
			}
		}
	}
	return out, nil
}

// volNamedStats reads what stat -c '%s|%i|%F|%y|%n' says of names, in their
// order: the line of each, without its name. One that is not there has none. A
// name can hold a line break, and one that is no text comes back as the guest
// got it (JSON).
func volNamedStats(out string, names []string) map[string]string {
	lines := make(map[string]string, len(names))
	for _, name := range names {
		f := strings.SplitN(out, "|", 5)
		if len(f) != 5 {
			break
		}
		if rest, ok := strings.CutPrefix(f[4], string([]rune(name))+"\n"); ok {
			lines[name], out = strings.Join(f[:4], "|"), rest
		}
	}
	return lines
}

// volTouchTimes renders an mtime for touch -d: with nanoseconds, and whole
// seconds for a touch that takes no fraction.
func volTouchTimes(ns int64) (string, string) {
	sec, nsec := ns/1e9, ns%1e9
	if nsec < 0 {
		sec, nsec = sec-1, nsec+1e9
	}
	return fmt.Sprintf("@%d.%09d", sec, nsec), fmt.Sprintf("@%d", sec)
}

// volParseStatLine reads the size, mtime (ms) and inode of a stat line.
func volParseStatLine(raw string) (size, mtimeMs int64, ino uint64, ok bool) {
	f := strings.SplitN(raw, "|", 4)
	if len(f) != 4 {
		return 0, 0, 0, false
	}
	size, err := strconv.ParseInt(f[0], 10, 64)
	ino, ierr := strconv.ParseUint(f[1], 10, 64)
	mt, perr := time.Parse("2006-01-02 15:04:05.999999999 -0700", f[3])
	if err != nil || ierr != nil || perr != nil {
		return 0, 0, 0, false
	}
	return size, mt.UnixMilli(), ino, true
}

// volSyncSettleTries is how often a sync looks for a head that holds the
// mount's newest commit before it waits for one with the commits held.
const volSyncSettleTries = 4

// volStepHold is a sync's commit hold, taken only around the steps that make
// copies appear in the guest (on .. off): a chunk's records and renames, the
// removals and their records, the links and directories recorded ahead, a
// database's swap. Staging runs unheld: a staged temp is transient and never
// indexed, and a copy is recorded as head's before it is renamed into place.
// pin keeps the hold to the end of the pass (a file written in place is
// recorded only after it is made). A nil *volStepHold does nothing.
type volStepHold struct {
	ctx     context.Context
	c       *vold.Client
	mountID string
	gen     int
	holder  string
	stop    func()
	pinned  bool
	held    volHeld
}

func (s *volStepHold) on() error {
	if s == nil || s.holder != "" {
		return nil
	}
	h := fmt.Sprintf("sync:%d", volSyncHolds.Add(1))
	if err := s.held.take(func(d time.Duration) error { return s.c.HoldAs(s.ctx, s.mountID, s.gen, h, d) }, vold.MaxHold); err != nil {
		rctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = s.c.HoldAs(rctx, s.mountID, s.gen, h, 0) // its answer may be what was lost
		cancel()
		return fmt.Errorf("sync: hold commits: %w", err)
	}
	s.holder, s.stop = h, volKeepHeld(s.ctx, s.c, s.mountID, s.gen, h, &s.held)
	return nil
}

// step is on, as a volGuestFS.stepHold: the chunks and databases take it.
func (s *volStepHold) step(context.Context) (func(), error) {
	if err := s.on(); err != nil {
		return nil, err
	}
	return s.off, nil
}

// pin takes the hold for the rest of the pass.
func (s *volStepHold) pin() error {
	if s == nil {
		return nil
	}
	s.pinned = true
	return s.on()
}

func (s *volStepHold) off() {
	if s == nil || s.holder == "" || s.pinned {
		return
	}
	s.release()
}

// release ends the hold, pinned or not (the pass is over), or has it end
// soon, if the guest agent may be at work still (volHeld).
func (s *volStepHold) release() {
	if s == nil || s.holder == "" {
		return
	}
	s.stop()
	var d time.Duration
	if s.held.unsure.Load() {
		d = volLogHoldLease
	}
	rctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = s.c.HoldAs(rctx, s.mountID, s.gen, s.holder, d)
	s.holder, s.stop, s.pinned = "", nil, false
}
