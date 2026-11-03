package main

// The drive change log on a read-only view (volSyncView): the guest shows a
// read-only bind of a writable private mount of the disk (the view path), and
// the log's puts and removals land there the way a catch-up's do, staged
// beside their path and renamed over it, so a view sees another mount's edit
// as soon as a read/write mount does instead of when head next moves.
//
// The rules are the read/write mount's (vol_logapply.go), less the commits:
//
//   - Exact base. The view's version at a path is what the log or a catch-up
//     last wrote there (still exactly as written: v.done), or, while the
//     guest's stat still matches it, the version of the commit the view
//     shows (MountedCommit, else the base). An entry applies only over one of
//     its bases; anything else waits for the catch-up.
//   - No commits: nothing is adopted and no commit is held. What the log did
//     at a path is recorded (volLogRecs, as for a read/write mount) and kept
//     in a small file per mount, written before the renames, because a view
//     has no vold adoption to keep it across a host agent restart.
//   - The catch-up never writes head's older version over a newer one the
//     log applied, nor brings back a file the log removed (volLogHoldBack),
//     and it brings every recorded path to head once head has it or the
//     record runs out (volViewOwed), so a path held back while head lagged
//     never stays different from head.
//   - Moves and folder ops are left to the catch-up: an entry that depends
//     on one finds its base missing here and waits for the catch-up too.
//   - A log batch and a catch-up never write at once: both hold the mount's
//     file gate while they write (volLogGate here, volFileGate there).
//   - Everything is per mount generation: a new generation is a new device,
//     and nothing written into the old one describes it.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// volLogViewMount: mi is a read-only view the change log applies to: the
// whole volume, shown through a view path over a writable device.
func volLogViewMount(mi vold.MountInfo) bool {
	return mi.ReadOnly && mi.View && !mi.Device.ReadOnly && mi.SubPath == "" && !mi.Closed
}

// volViewLog is a view's change-log state for one mount generation.
type volViewLog struct {
	gen int
	// path: the view path the guest gave for this generation ("" not asked).
	path string
	// done: what the log or a catch-up last wrote at each file path (its
	// vid, and its stat line right after). Read and written under the
	// mount's file gate.
	done map[string]volSyncedFile
}

var (
	volViewLogMu sync.Mutex // before volLogMu, never after it
	volViewLogs  = map[string]*volViewLog{}
)

// volViewLogOf is the view's state for mi's generation. A newer generation
// starts afresh: the records and copies of the old one are dropped, with
// their file. The first sight of a mount in this process loads the records
// an earlier one kept for this generation. nil: mi is an older generation
// than one already seen (a stale read).
func volViewLogOf(mi vold.MountInfo) *volViewLog {
	volViewLogMu.Lock()
	defer volViewLogMu.Unlock()
	v := volViewLogs[mi.MountID]
	switch {
	case v != nil && v.gen == mi.Generation:
		return v
	case v != nil && v.gen > mi.Generation:
		return nil
	}
	first := v == nil
	v = &volViewLog{gen: mi.Generation, done: map[string]volSyncedFile{}}
	volViewLogs[mi.MountID] = v
	var recs map[string]volLogRec
	if first {
		recs = volViewLogLoad(mi.MountID, mi.Generation)
	} else {
		_ = os.Remove(volViewLogFile(mi.MountID))
	}
	volLogMu.Lock()
	if len(recs) > 0 {
		volLogRecs[mi.MountID] = recs
	} else {
		delete(volLogRecs, mi.MountID)
	}
	volLogMu.Unlock()
	return v
}

// volViewLogPath is where the guest shows mi's view (asked once per
// generation), "" when it shows the disk in place or cannot say.
func volViewLogPath(ctx context.Context, sandboxID string, mi vold.MountInfo) string {
	v := volViewLogOf(mi)
	if v == nil {
		return ""
	}
	volViewLogMu.Lock()
	p := v.path
	volViewLogMu.Unlock()
	if p != "" {
		return p
	}
	_, view, err := (volGuest{}).MountView(ctx, sandboxID, volGuestMountReq(mi.MountPath, true, true, mi.Device))
	if err != nil || view == "" {
		return ""
	}
	volViewLogSetPath(v, view)
	return view
}

func volViewLogSetPath(v *volViewLog, view string) {
	volViewLogMu.Lock()
	v.path = view
	volViewLogMu.Unlock()
}

// volViewLogForget drops what a view kept once its mount is gone.
func volViewLogForget(mountID string) {
	volViewLogMu.Lock()
	delete(volViewLogs, mountID)
	volLogMu.Lock()
	delete(volLogRecs, mountID)
	volLogMu.Unlock()
	volViewLogMu.Unlock()
	_ = os.Remove(volViewLogFile(mountID))
}

// volViewLogSweep removes the record files of mounts vold no longer has (one
// that ended while no host agent ran): live is every mount vold knows.
func volViewLogSweep(live []vold.MountInfo) {
	known := make(map[string]bool, len(live))
	for _, m := range live {
		known[m.MountID] = true
	}
	files, _ := filepath.Glob(filepath.Join(dataRoot, "vol-sync", "*"+volViewLogSuffix))
	for _, f := range files {
		if id := strings.TrimSuffix(filepath.Base(f), volViewLogSuffix); !known[id] {
			_ = os.Remove(f)
		}
	}
}

const volViewLogSuffix = ".viewlog.json"

func volViewLogFile(mountID string) string {
	return filepath.Join(dataRoot, "vol-sync", mountID+volViewLogSuffix)
}

// volViewLogState is a view's record file: its generation and records.
type volViewLogState struct {
	Gen  int               `json:"gen"`
	Recs []vold.AdoptEntry `json:"recs"`
}

// volViewLogSave writes the view's records (volLogRecs) to its file,
// atomically; none removes it.
func volViewLogSave(mountID string, gen int) error {
	volLogMu.Lock()
	recs := volLogRecs[mountID]
	st := volViewLogState{Gen: gen, Recs: make([]vold.AdoptEntry, 0, len(recs))}
	for p, r := range recs {
		st.Recs = append(st.Recs, vold.AdoptEntry{Path: p, Vid: volimg.VidString(r.vid), Gone: r.op == "del", LogAt: r.at.UnixMilli()})
	}
	volLogMu.Unlock()
	f := volViewLogFile(mountID)
	if len(st.Recs) == 0 {
		if err := os.Remove(f); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		return nil
	}
	b, err := json.Marshal(st)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(f), 0o700); err != nil {
		return err
	}
	tmp := f + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, f)
}

// volViewLogLoad reads the records kept for gen; a file of another
// generation is removed.
func volViewLogLoad(mountID string, gen int) map[string]volLogRec {
	f := volViewLogFile(mountID)
	b, err := os.ReadFile(f)
	if err != nil {
		return nil
	}
	var st volViewLogState
	if json.Unmarshal(b, &st) != nil || st.Gen != gen {
		_ = os.Remove(f)
		return nil
	}
	recs := map[string]volLogRec{}
	for _, e := range st.Recs {
		v, err := volimg.ParseULID(e.Vid)
		if err != nil || e.LogAt <= 0 {
			continue
		}
		r := volLogRec{op: "put", vid: v, at: time.UnixMilli(e.LogAt)}
		if e.Gone {
			r.op = "del"
		}
		recs[e.Path] = r
	}
	return recs
}

// volViewLogRecord records what a batch is about to do at paths of a view,
// in memory and in its file, before the renames or removals: a record of a
// change that then does not happen only holds that path back from head a
// while (and the catch-up then brings it to head), while a change without
// one could be undone by head's older version.
func volViewLogRecord(mountID string, gen int, entries []vold.AdoptEntry) error {
	if len(entries) == 0 {
		return nil
	}
	now := time.Now()
	recs := make(map[string]volLogRec, len(entries))
	for _, e := range entries {
		v, err := volimg.ParseULID(e.Vid)
		if err != nil {
			continue
		}
		r := volLogRec{op: "put", vid: v, at: now}
		if e.Gone {
			r.op = "del"
		}
		recs[e.Path] = r
	}
	volLogNote(mountID, recs)
	return volViewLogSave(mountID, gen)
}

func (a *volLogApplier) recordView(entries []vold.AdoptEntry) error {
	return volViewLogRecord(a.mountID, a.gen, entries)
}

// volLogOverBase decides an entry at a path whose version here is cur
// (known: cur is certain): apply it (the view holds one of its bases), or
// not, with kept when the view holds a version the entry does not apply
// over (the catch-up decides it) rather than the entry's own.
func volLogOverBase(e *volLogEff, cur string, known bool, local volLocal) (apply, kept bool) {
	switch {
	case known && e.Op == "put" && cur == e.Vid, known && e.Op == "del" && cur == "" && !local.exists:
		return false, false // already there
	case !known || !e.bases[cur]:
		return false, true
	}
	return true, false
}

// volViewMoveSources turns a run of moves and folder ops into what a view
// applies of it: the removal of each moved file's source, based on the
// version the move took from there. skipped counts the rest.
func volViewMoveSources(ns []*volLogEff) (srcs []*volLogEff, skipped int) {
	for _, e := range ns {
		if e.Op == "mv" && e.SrcPath != "" && e.SrcBaseVid != "" && volimg.ValidIndexPath(e.SrcPath) && !volLogNeverFast(e.SrcPath) {
			srcs = append(srcs, &volLogEff{volLogEntry: volLogEntry{Seq: e.Seq, Path: e.SrcPath, Op: "del", BaseVid: e.SrcBaseVid, At: e.At},
				bases: map[string]bool{e.SrcBaseVid: true}, last: e.last})
		} else {
			skipped++
		}
	}
	return srcs, skipped
}

// stepView applies one batch to a read-only view under the mount's file
// gate: step's guarded removals and staged copies, with the records kept by
// volViewLogRecord instead of adopted.
func (a *volLogApplier) stepView(ctx context.Context, s volLogStep) error {
	if s.ns != nil {
		// Folder ops, and where a moved file went: the catch-up brings them.
		// An entry after one that depends on it finds its base missing here
		// and waits too. Where a moved file was is removed now (guarded,
		// recorded like any removal): nothing else ever removes it from a
		// view whose head never held it (a put and its move folded into one
		// merge), so left to the catch-up it stayed for good.
		srcs, skipped := volViewMoveSources(s.ns)
		a.n["skipped"] += skipped
		if len(srcs) == 0 {
			return nil
		}
		s = volLogStep{dels: srcs}
	}
	puts := a.prepare(ctx, s.puts)
	var paths []string
	for _, e := range s.dels {
		paths = append(paths, e.Path)
	}
	for _, p := range puts {
		paths = append(paths, p.eff.Path)
		if d := volimg.ParentOf(p.eff.Path); d != "" {
			paths = append(paths, d)
		}
	}
	if len(paths) == 0 {
		return nil
	}
	slices.Sort(paths)
	paths = slices.Compact(paths)
	defer a.lockFiles(paths)()
	n := a.n
	mi, err := a.c.Mount(ctx, a.mountID, 0)
	if errors.Is(err, vold.ErrNotFound) {
		volViewLogForget(a.mountID)
		return errVolMountGone
	}
	if err != nil {
		return err
	}
	if mi.SandboxID != a.sandboxID || mi.Generation != a.gen || !volLogViewMount(mi) {
		return fmt.Errorf("%w: view %s is not live on %s", errVolMountGone, a.mountID, a.sandboxID)
	}
	v := volViewLogOf(mi)
	if v == nil {
		return fmt.Errorf("%w: view %s moved to a newer device", errVolMountGone, a.mountID)
	}
	// What the view shows. A catch-up that stopped part way (Toward) left
	// some paths at another version: their stat does not match this
	// commit's, so they are not known here and wait for the next catch-up.
	shown := mi.Mounted
	if shown.ImageSha == "" {
		shown = mi.BaseRef
	}
	sIdx, err := volimg.LoadIndex(ctx, a.gw.BlockStore(), a.org, a.volumeID, volimgRef(shown))
	if err != nil {
		return fmt.Errorf("logapply: view index: %w", err)
	}
	locals, err := a.g.statAll(ctx, paths)
	if err != nil {
		return err
	}
	done := v.done
	over := func(e *volLogEff, local volLocal) bool {
		cur, known := volLogCurOf(ctx, a.mountID, sIdx, done, e.Path, local)
		apply, kept := volLogOverBase(e, cur, known, local)
		if kept {
			n["kept"]++
		}
		return apply
	}

	var dels []volGuardOp
	var gone []vold.AdoptEntry
	delEff := map[string]*volLogEff{}
	for _, e := range s.dels {
		local := locals[e.Path]
		if !over(e, local) {
			continue
		}
		if !local.exists || local.isDir || local.raw == "" {
			n["kept"]++
			continue
		}
		dels = append(dels, volGuardOp{del: true, path: e.Path, expect: local.guard()})
		gone = append(gone, vold.AdoptEntry{Path: e.Path, Vid: e.BaseVid, Gone: true})
		delEff[e.Path] = e
	}
	var items []volStageItem
	byEntry := map[*volimg.Entry]*volLogPut{}
	for _, p := range puts {
		e, local := p.eff, locals[p.eff.Path]
		if !over(e, local) {
			continue
		}
		if d := volimg.ParentOf(e.Path); d != "" {
			if pl := locals[d]; !pl.exists || !pl.isDir || pl.isLink {
				n["kept"]++
				continue
			}
		}
		if local.exists && (local.isDir || local.raw == "") {
			n["kept"]++
			continue
		}
		expect := "MISSING"
		if local.exists {
			expect = local.guard()
		}
		items = append(items, volStageItem{path: e.Path, e: p.we, expect: expect})
		byEntry[p.we] = p
	}
	if len(dels) > 0 {
		if err := volViewLogRecord(a.mountID, a.gen, gone); err != nil {
			return fmt.Errorf("logapply: record removals: %w", err)
		}
		res, err := a.g.guarded(ctx, dels)
		if err != nil {
			return err
		}
		for i, r := range res {
			if r.done {
				n["applied"]++
				delete(done, dels[i].path)
				a.noteLag(delEff[dels[i].path])
			} else {
				n["kept"]++
			}
		}
	}
	if len(items) == 0 {
		return nil
	}
	cn, err := a.g.applyChunk(ctx, a.c, mi, items, func(e *volimg.Entry, w io.Writer) error {
		p := byEntry[e]
		if p.body != nil {
			_, err := w.Write(p.body)
			return err
		}
		return a.gw.Read(ctx, a.org, p.src.img, e, 0, int64(e.Size), w)
	}, done)
	n["applied"], n["kept"] = n["applied"]+cn.applied, n["kept"]+cn.kept
	if err != nil {
		return err
	}
	for _, it := range items {
		if d, ok := done[it.path]; ok && d.vid == it.e.Vid {
			a.noteLag(byEntry[it.e].eff)
		}
	}
	return nil
}

// volViewLogPending: mountID is a read-only view this process applies the
// log to, with records still to settle.
func volViewLogPending(mountID string) bool {
	volViewLogMu.Lock()
	_, view := volViewLogs[mountID]
	volViewLogMu.Unlock()
	return view && volViewLogOwes(mountID)
}

// volViewLogOwes: the view has log records still to settle.
func volViewLogOwes(mountID string) bool {
	volLogMu.Lock()
	defer volLogMu.Unlock()
	return len(volLogRecs[mountID]) > 0
}

// volViewOwed is what a view's catch-up adds for the paths the log recorded
// that its changes (the diff from the shown commit to head) do not name.
//
// A path the log brought past head is held back (volLogHoldBack) while head
// lags, and the catch-up still moves the view's commit to head. If head then
// never changes that path again (the writer's version lost to the merge, or
// the volume went quiet), no later diff names it, and the view would keep a
// version head does not have for good. So the records are the view's debt:
// each catch-up looks every recorded path up in head, and once head has the
// recorded version or a newer one, or the record ran out (volLogHoldFor),
// the path is brought to head's state (settled: drop the record once the
// catch-up lands); until then it waits. A catch-up that leaves records
// waiting is followed by another (volSyncFollowUp), even without a head
// move. settled holds each record as it was read: a batch that records the
// path again while the catch-up stages (it yields its gate) made a new one,
// which the catch-up's landing must not drop (volViewLogSettle).
func volViewOwed(ctx context.Context, mountID string, head *volimg.Index, changes []volimg.Change, now time.Time) (owed []volimg.Change, settled map[string]volLogRec, waiting int, err error) {
	volLogMu.Lock()
	recs := make(map[string]volLogRec, len(volLogRecs[mountID]))
	for p, r := range volLogRecs[mountID] {
		recs[p] = r
	}
	volLogMu.Unlock()
	if len(recs) == 0 {
		return nil, nil, 0, nil
	}
	named := make(map[string]bool, len(changes))
	for _, ch := range changes {
		named[ch.Path] = true
	}
	paths := make([]string, 0, len(recs))
	for p := range recs {
		if !named[p] {
			paths = append(paths, p)
		}
	}
	slices.Sort(paths)
	for _, p := range paths {
		r := recs[p]
		he, inHead, err := head.Lookup(ctx, p)
		if err != nil {
			return nil, nil, 0, err
		}
		var hv [16]byte
		if inHead {
			hv = he.Vid
		}
		resolved := inHead && (r.op == "put" && bytes.Compare(hv[:], r.vid[:]) >= 0 || r.op == "del" && bytes.Compare(hv[:], r.vid[:]) > 0) ||
			!inHead && r.op == "del"
		if !resolved && now.Sub(r.at) <= volLogHoldFor {
			waiting++
			continue
		}
		if settled == nil {
			settled = map[string]volLogRec{}
		}
		settled[p] = r
		// Head's state, whatever the view holds: a record says what a batch
		// meant to do, not that it did (volViewLogRecord).
		if inHead {
			owed = append(owed, volimg.Change{Path: p, M: he})
		} else {
			owed = append(owed, volimg.Change{Path: p, Del: true})
		}
	}
	return owed, settled, waiting, nil
}

// volViewLogSettle drops the records a landed catch-up settled, each only
// while it is still the record the catch-up read: one a change-log batch
// made since is the debt of a change the catch-up never saw.
func volViewLogSettle(mountID string, gen int, settled map[string]volLogRec) {
	if len(settled) > 0 {
		volLogMu.Lock()
		for p, r := range settled {
			if cur, ok := volLogRecs[mountID][p]; ok && cur.op == r.op && cur.vid == r.vid && cur.at.Equal(r.at) {
				delete(volLogRecs[mountID], p)
			}
		}
		volLogMu.Unlock()
	}
	if err := volViewLogSave(mountID, gen); err != nil {
		log.Printf("[host-agent] view %s: save log records: %v", mountID, err)
	}
}

// volViewLogWroteSince is, for a view's catch-up, whether a change-log batch
// changed a path since the catch-up began tracking it (at since): touched
// says the batch looked at the path (volLogTrackExact), and a batch records
// every put or removal before it makes it (volViewLogRecord), so a record
// from since on is the mark of one. A path a batch looked at and left alone
// has no such record: the catch-up still writes head's version there.
func volViewLogWroteSince(mountID string, touched func(string) bool, since time.Time) func(string) bool {
	return func(p string) bool {
		if !touched(p) {
			return false
		}
		r, ok := volLogRecFor(mountID, p)
		return ok && !r.at.Before(since)
	}
}

// volViewAtHead drops from a catch-up's changes the files the view already
// holds at head's version: what the log (or an earlier catch-up) wrote
// there, untouched since. Without it every file the log brought in was
// written again by the catch-up whose head caught up with it. Under the
// file gate. The paths it keeps are forgotten in done: they are about to
// be written or removed.
func volViewAtHead(ctx context.Context, g volGuestFS, done map[string]volSyncedFile, changes []volimg.Change) []volimg.Change {
	var cand []string
	for _, ch := range changes {
		if !ch.Del && ch.M != nil && ch.M.Type == volimg.TypeFile {
			if d, ok := done[ch.Path]; ok && d.vid == ch.M.Vid {
				cand = append(cand, ch.Path)
			}
		}
	}
	var locals map[string]volLocal
	if len(cand) > 0 {
		locals, _ = g.statAll(ctx, cand)
	}
	out := changes[:0:0]
	for _, ch := range changes {
		if l, ok := locals[ch.Path]; ok && volOwnCopy(done, ch.Path, l) {
			continue
		}
		delete(done, ch.Path)
		out = append(out, ch)
	}
	return out
}

// volViewNoteWritten records what a landed catch-up wrote at its files (head's
// vid and the stat right after), so the log can apply over them: a file a
// catch-up copied has a new inode, and no longer matches the shown commit's
// entry.
func volViewNoteWritten(ctx context.Context, g volGuestFS, done map[string]volSyncedFile, files []*volimg.Entry) {
	if len(files) == 0 {
		return
	}
	paths := make([]string, len(files))
	for i, e := range files {
		paths[i] = e.Path
	}
	locals, err := g.statAll(ctx, paths)
	if err != nil {
		return
	}
	for _, e := range files {
		if l := locals[e.Path]; l.exists && !l.isDir && l.raw != "" && l.size == int64(e.Size) {
			done[e.Path] = volSyncedFile{vid: e.Vid, raw: l.raw}
		}
	}
}
