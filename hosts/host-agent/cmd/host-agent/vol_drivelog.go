package main

// The drive change log (behind the control plane's per-volume flag, policy
// DriveLog): a fast lane beside the merge for ordinary closed files.
//
// Writer: a durable commit's own file creates, replaces and deletes go to the
// volume's ordered log on the control plane (volLogChanges here, the append
// in vold/drivelog.go). Only what is safe to replay path by path is logged:
// a regular file the commit wrote itself (not a sync's adopted copy), that
// was a regular file or absent before, and is not part of a SQLite
// database; such a file moved unchanged (one mv entry for both paths); and
// an empty folder made or removed. Links, type changes, moved or removed
// trees, hard links and SQLite families are left to the merge.
//
// Receiver: the control plane sends every other live mount volume.logapply.
// (Moves and folder ops: vol_drivelog_ns.go.)
// The host reads the entries after its cursor and applies each one only when
// the guest holds exactly the entry's base version (the writer changed what
// this mount has, so per-file last-write-wins takes the writer's), with the
// sync's own guarded, adopted-before-rename copies. Anything else (the guest
// changed the path, a different base, a missing parent) is left alone: the
// merge decides it and the next volume.sync delivers the result. Applied
// copies are adopted with the writer's vid, so this mount's next commit never
// sends them back as its own (a merge never applies a file whose vid is not
// the committing mount's).
//
// The merge's head stays the authority. Until head has a version at least as
// new as one the log applied, a sync holds that path back (volLogHoldBack)
// instead of writing head's older copy over it, for at most volLogHoldFor.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// volLogMaxChanges: a commit with more loggable changes than this (a big
// tree landing) is left to the merge whole.
const volLogMaxChanges = 2000

// volLogChanges picks the changes of a commit's delta (ops, against base) the
// drive change log may carry. commitID's vid marks what the commit wrote
// itself; anything else in ops is a copy a sync adopted.
//
// Order: new folders first (parents before children), then the file
// changes in ops order, then removed folders (children before parents), so
// a receiver applying them in order always has the folder a change needs.
func volLogChanges(ctx context.Context, base *volimg.Index, ops []volimg.EntryOp, commitID string, gone map[string]bool) []vold.LogChange {
	if base == nil || len(ops) == 0 {
		return nil
	}
	own := volimg.VidOf(commitID)
	lookup := func(p string) *volimg.Entry {
		e, ok, err := base.Lookup(ctx, p)
		if err != nil || !ok {
			return nil
		}
		return e
	}
	// What the commit did at each path: removed the base's entry, wrote a
	// new one, or both. Both is an entry replaced by a new inode (an atomic
	// save, or a sync's copy renamed into place): the old inode's row goes
	// and the new one comes. That is a replace, never a delete: logged as
	// one, every mount that still had the old version removed a file its
	// writer had only rewritten.
	dels := map[string]bool{}
	puts := map[string]*volimg.Entry{}
	var order []string
	for i := range ops {
		op := &ops[i]
		p := op.Path
		if op.Entry != nil {
			p = op.Entry.Path
		}
		if !dels[p] && puts[p] == nil {
			order = append(order, p)
		}
		if op.Del || op.Entry == nil {
			dels[p] = true
		} else {
			puts[p] = op.Entry
		}
	}
	// movedFrom finds the base path whose inode now sits at p: the path was
	// removed by this commit and nothing new took it. A path the base had
	// with the same inode is not a move (it is p itself).
	movedFrom := func(p string, e *volimg.Entry) (string, *volimg.Entry) {
		if e.Ino == 0 {
			return "", nil
		}
		rows, err := base.ByIno(ctx, e.Ino)
		if err != nil {
			return "", nil
		}
		for _, r := range rows {
			if r.Path == p || r.Igen != e.Igen || !dels[r.Path] || puts[r.Path] != nil {
				continue
			}
			if b := lookup(r.Path); b != nil && b.Type == e.Type {
				return r.Path, b
			}
		}
		return "", nil
	}
	// Folders: a new one is a mkdir, one removed that the base had empty is
	// an rmdir. A folder removed with its contents, moved, replaced, or that
	// changed type is a tree change: the merge decides it and everything
	// under it.
	treeChange := map[string]bool{}
	newDir := map[string]bool{}
	var mkdirs, rmdirs []string
	for _, p := range order {
		b := lookup(p)
		e := puts[p]
		switch {
		case dels[p] && b != nil && b.Type == volimg.TypeDir:
			kids, err := base.Children(ctx, p, "", 1)
			if e != nil || err != nil || len(kids) > 0 {
				treeChange[p] = true
			} else {
				rmdirs = append(rmdirs, p)
			}
		case e != nil && e.Type == volimg.TypeDir && b != nil && b.Type != volimg.TypeDir:
			treeChange[p] = true // a type change
		case e != nil && e.Type == volimg.TypeDir && b == nil:
			if src, _ := movedFrom(p, e); src != "" {
				treeChange[p], treeChange[src] = true, true // a folder moved
			} else {
				newDir[p] = true
				mkdirs = append(mkdirs, p)
			}
		}
	}
	underTreeChange := func(p string) bool {
		for d := volimg.ParentOf(p); d != ""; d = volimg.ParentOf(d) {
			if treeChange[d] {
				return true
			}
		}
		return false
	}
	// A path's folder is one the base had, or one this commit made.
	parentOK := func(p string) bool {
		d := volimg.ParentOf(p)
		if d == "" || newDir[d] {
			return true
		}
		pe := lookup(d)
		return pe != nil && pe.Type == volimg.TypeDir && !dels[d]
	}
	plain := func(p string) bool {
		return p != "" && volimg.ValidIndexPath(p) && !volimg.IsTransient(p) && !underTreeChange(p) && !volLogNeverFast(p)
	}
	sqlite := func(p string) bool {
		if _, ok := volimg.SQLiteSidecar(p); ok || volLogNeverFast(p) {
			return true
		}
		for _, s := range []string{"-wal", "-journal"} {
			if dels[p+s] || puts[p+s] != nil {
				return true
			}
			if lookup(p+s) != nil {
				return true
			}
		}
		return false
	}
	// A plain file with one link, as the base had it ("" for none) or not
	// one at all.
	baseFile := func(p string) (vid string, ok bool) {
		b := lookup(p)
		if b == nil {
			return "", true
		}
		if b.Type != volimg.TypeFile || b.Nlink > 1 {
			return "", false
		}
		return volimg.VidString(b.Vid), true
	}

	// Moves: a file the commit wrote whose inode the base had at a path the
	// commit removed, with nothing changed but the name. Either both of its
	// paths go on the log as one entry or neither does. A file moved and
	// also edited is a new file and a delete, as before.
	moveOf := map[string]string{} // dst -> src
	isSrc := map[string]bool{}
	for _, p := range order {
		e := puts[p]
		if e == nil || e.Type != volimg.TypeFile || e.Vid != own || e.Nlink > 1 {
			continue
		}
		if b := lookup(p); b != nil && !dels[p] {
			continue // the same inode as before: an edit in place
		}
		src, b := movedFrom(p, e)
		if src == "" || gone[src] || b.Nlink > 1 || !volLogSameData(b, e) {
			continue
		}
		moveOf[p] = src
		isSrc[src] = true
	}

	var out []vold.LogChange
	sort.Strings(mkdirs)
	for _, p := range mkdirs {
		if e := puts[p]; e.Vid == own && plain(p) && parentOK(p) {
			out = append(out, vold.LogChange{Path: p, Op: "mkdir", Vid: volimg.VidString(e.Vid)})
		}
	}
	for _, p := range order {
		if isSrc[p] || newDir[p] || !plain(p) || !parentOK(p) {
			continue
		}
		bv, ok := baseFile(p)
		if !ok || sqlite(p) {
			continue // a type change, a hard link, a database
		}
		e := puts[p]
		switch {
		case e != nil:
			if e.Type != volimg.TypeFile || e.Vid != own || e.Nlink > 1 {
				continue // not a plain file, or a copy a sync adopted
			}
			lc := vold.LogChange{Path: p, Op: "put", Vid: volimg.VidString(e.Vid), BaseVid: bv, Size: int64(e.Size)}
			if src, ok := moveOf[p]; ok {
				sv, sok := baseFile(src)
				if !plain(src) || !sok || sv == "" || sqlite(src) {
					continue // the move stays whole with the merge
				}
				lc.Op, lc.SrcPath, lc.SrcBaseVid = "mv", src, sv
			}
			out = append(out, lc)
		case dels[p]:
			if bv == "" || gone[p] {
				continue // nothing was there, or a sync removed it: not this mount's delete
			}
			out = append(out, vold.LogChange{Path: p, Op: "del", BaseVid: bv})
		}
		if len(out) > volLogMaxChanges {
			return nil
		}
	}
	sort.Sort(sort.Reverse(sort.StringSlice(rmdirs)))
	for _, p := range rmdirs {
		if plain(p) && !gone[p] && !treeChange[p] { // a folder moved away is not removed
			out = append(out, vold.LogChange{Path: p, Op: "rmdir", BaseVid: volimg.VidString(lookup(p).Vid)})
		}
	}
	if len(out) > volLogMaxChanges {
		return nil
	}
	return out
}

// volLogSameData: e is b under another name, its data, mode, owner and
// attributes untouched (a rename moves only the inode's change time).
func volLogSameData(b, e *volimg.Entry) bool {
	if b.Type != volimg.TypeFile || e.Type != volimg.TypeFile || b.Size != e.Size || b.MtimeNs != e.MtimeNs ||
		b.Mode != e.Mode || b.UID != e.UID || b.GID != e.GID || !bytes.Equal(b.Xattrs, e.Xattrs) || len(b.Extents) != len(e.Extents) {
		return false
	}
	for i := range b.Extents {
		if b.Extents[i] != e.Extents[i] {
			return false
		}
	}
	return true
}

// AppendDriveLog appends one commit's changes to its volume's change log.
func (volCP) AppendDriveLog(ctx context.Context, mountID string, r vold.DriveLogReq) error {
	return volPost(ctx, volPath("mounts/%s/log", url.PathEscape(mountID)), r, nil, 15*time.Second)
}

// volLogEntry is one change-log entry as the control plane serves it.
type volLogEntry struct {
	Seq     int64          `json:"seq"`
	Path    string         `json:"path"`
	Op      string         `json:"op"`
	Vid     string         `json:"vid"`
	BaseVid string         `json:"baseVid"`
	Size    int64          `json:"size"`
	MountID string         `json:"mountId"`
	Commit  vold.CommitRef `json:"commit"`
	// mv: where the file was, and its version there.
	SrcPath    string `json:"srcPath,omitempty"`
	SrcBaseVid string `json:"srcBaseVid,omitempty"`
}

// volLogPage: Last is the last seq the page covers (served or not: this
// mount's own entries and contested ones are not served); More says a next
// page follows.
type volLogPage struct {
	Entries []volLogEntry `json:"entries"`
	Last    int64         `json:"last"`
	More    bool          `json:"more"`
}

// volGetDriveLog reads the entries after seq `after` other mounts wrote.
func volGetDriveLog(ctx context.Context, mountID string, after int64) (volLogPage, error) {
	var out volLogPage
	p := volPath("mounts/%s/log", url.PathEscape(mountID)) + fmt.Sprintf("?after=%d&limit=%d", after, volLogPageSize)
	cctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(cctx, http.MethodGet, cpURL+p, nil)
	if err != nil {
		return out, err
	}
	req.Header.Set("Authorization", "Bearer "+bearerToken())
	resp, err := (&http.Client{Transport: cpTransport}).Do(req)
	if err != nil {
		return out, err
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 16<<20))
	if resp.StatusCode >= 300 {
		return out, &httpStatusError{status: resp.StatusCode, body: string(b)}
	}
	return out, json.Unmarshal(b, &out)
}

const volLogPageSize = 500

// volLogRunFor: a log-apply run starts no new round after this.
const volLogRunFor = 30 * time.Second

// volLogHoldLease is a log apply's commit hold: one step (a chunk's records
// and renames, or a batch of removals) never takes this long.
const volLogHoldLease = 15 * time.Second

// volLogHoldFor bounds how long a sync keeps a path the log applied out of
// head's reach: past it, head's version goes in as it would without the log.
const volLogHoldFor = 60 * time.Second

// volLogRec is what the log last did at a path of a mount: put (the guest got
// vid) or del (the guest's copy of vid was removed).
type volLogRec struct {
	op  string
	vid [16]byte
	at  time.Time
}

var (
	volLogMu      sync.Mutex
	volLogRecs    = map[string]map[string]volLogRec{} // mountID -> path -> rec
	volLogCursors = map[string]int64{}                // mountID -> last seq handled
	volLogRuns    = map[string]*volLogRun{}
)

type volLogRun struct{ again bool }

var volLogHolds atomic.Uint64

// volLogHoldBack drops from a sync's changes (diff of the mount's commit
// against head) the paths the log brought further than head has yet: head's
// older copy must not replace the newer one, nor bring back a file the log
// removed. It returns the changes to apply and how many it held back.
func volLogHoldBack(mountID string, changes []volimg.Change, now time.Time) ([]volimg.Change, int) {
	volLogMu.Lock()
	defer volLogMu.Unlock()
	recs := volLogRecs[mountID]
	if len(recs) == 0 {
		return changes, 0
	}
	out := changes[:0:0]
	held := 0
	for _, ch := range changes {
		r, ok := recs[ch.Path]
		if !ok {
			out = append(out, ch)
			continue
		}
		if now.Sub(r.at) > volLogHoldFor {
			delete(recs, ch.Path)
			out = append(out, ch)
			continue
		}
		var hv [16]byte
		if !ch.Del && ch.M != nil {
			hv = ch.M.Vid
		}
		switch {
		case !ch.Del && ch.M != nil && r.op == "put" && bytes.Compare(hv[:], r.vid[:]) >= 0,
			!ch.Del && ch.M != nil && r.op == "del" && bytes.Compare(hv[:], r.vid[:]) > 0:
			// Head has this version or a newer one: the record is done.
			delete(recs, ch.Path)
			out = append(out, ch)
		default:
			held++
		}
	}
	return out, held
}

// volLogNote records what the log did at paths of a mount.
func volLogNote(mountID string, recs map[string]volLogRec) {
	if len(recs) == 0 {
		return
	}
	volLogMu.Lock()
	defer volLogMu.Unlock()
	m := volLogRecs[mountID]
	if m == nil {
		m = map[string]volLogRec{}
		volLogRecs[mountID] = m
	}
	for p, r := range recs {
		m[p] = r
	}
}

func volLogRecFor(mountID, p string) (volLogRec, bool) {
	volLogMu.Lock()
	defer volLogMu.Unlock()
	r, ok := volLogRecs[mountID][p]
	return r, ok
}

// volCmdLogApply (volume.logapply): bring the entries other mounts appended
// into this mount. A second one arriving while one runs asks it for another
// round and returns at once.
func volCmdLogApply(ctx context.Context, payload json.RawMessage) (any, error) {
	var p struct {
		SandboxID string `json:"sandboxId"`
		MountID   string `json:"mountId"`
		From      int64  `json:"from"`
	}
	if err := json.Unmarshal(payload, &p); err != nil || validateIdentifier("sandbox_id", p.SandboxID) != nil || p.MountID == "" {
		return nil, fmt.Errorf("volume.logapply: invalid payload")
	}
	volLogMu.Lock()
	if _, ok := volLogCursors[p.MountID]; !ok && p.From > 0 {
		volLogCursors[p.MountID] = p.From - 1
	}
	if r := volLogRuns[p.MountID]; r != nil {
		r.again = true
		volLogMu.Unlock()
		return map[string]any{"coalesced": true}, nil
	}
	run := &volLogRun{}
	volLogRuns[p.MountID] = run
	volLogMu.Unlock()
	handoff := false
	defer func() {
		volLogMu.Lock()
		delete(volLogRuns, p.MountID)
		volLogMu.Unlock()
		if handoff {
			go func() {
				b, _ := json.Marshal(map[string]any{"sandboxId": p.SandboxID, "mountId": p.MountID})
				_, _ = volCmdLogApply(context.Background(), b)
			}()
		}
	}()
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	total := map[string]int{}
	started := time.Now()
	for round := 0; ; round++ {
		if round > 0 && time.Since(started) > volLogRunFor {
			// A steady stream keeps a run going round after round: hand the
			// rest to a fresh run rather than run into this one's deadline
			// in the middle of a step.
			handoff = true
			break
		}
		volLogMu.Lock()
		run.again = false
		after := volLogCursors[p.MountID]
		volLogMu.Unlock()
		page, err := volGetDriveLog(ctx, p.MountID, after)
		if err != nil {
			return nil, fmt.Errorf("volume.logapply: read log: %w", err)
		}
		next := after
		for _, e := range page.Entries {
			if e.Seq > next {
				next = e.Seq
			}
		}
		if len(page.Entries) > 0 {
			n, err := volLogApply(ctx, p.SandboxID, p.MountID, page.Entries)
			for k, v := range n {
				total[k] += v
			}
			if err != nil {
				// Not advanced: the next append retries them (the merge and
				// the next sync bring them meanwhile).
				return nil, err
			}
		}
		if page.Last > next {
			next = page.Last // the rest are this mount's own or contested
		}
		volLogMu.Lock()
		if next > volLogCursors[p.MountID] {
			volLogCursors[p.MountID] = next
		}
		again := run.again || page.More
		volLogMu.Unlock()
		if !again {
			break
		}
	}
	return map[string]any{"applied": total["applied"], "kept": total["kept"], "skipped": total["skipped"]}, nil
}

// volLogEff is the change at one path after folding a run of entries: the
// first one's base, the last one's version.
type volLogEff struct {
	volLogEntry
	base string
	skip bool // entries the run cannot fold (two writers): left to the merge
	lag  time.Duration
}

// volLogFold folds entries (in seq order) per path. A later entry continues
// the earlier one only when its base is the earlier one's version.
func volLogFold(entries []volLogEntry) []*volLogEff {
	byPath := map[string]*volLogEff{}
	var order []*volLogEff
	for _, e := range entries {
		if e.Path == "" || !volimg.ValidIndexPath(e.Path) || volimg.IsTransient(e.Path) || volLogNeverFast(e.Path) || (e.Op != "put" && e.Op != "del") {
			continue
		}
		cur := byPath[e.Path]
		if cur == nil {
			cur = &volLogEff{volLogEntry: e, base: e.BaseVid}
			byPath[e.Path] = cur
			order = append(order, cur)
			continue
		}
		prev := ""
		if cur.Op == "put" {
			prev = cur.Vid
		}
		if e.BaseVid != prev {
			cur.skip = true
		}
		base := cur.base
		cur.volLogEntry = e
		cur.base = base
	}
	return order
}

// volLogApply applies one page of entries to a live read/write drive mount,
// in seq order: a run of file puts and deletes folded per path
// (volLogApplyFiles), a run of moves and folder ops one by one
// (volLogApplyNS, vol_drivelog_ns.go).
func volLogApply(ctx context.Context, sandboxID, mountID string, entries []volLogEntry) (map[string]int, error) {
	n := map[string]int{}
	for i := 0; i < len(entries); {
		ns := volLogNamespaceOp(entries[i].Op)
		j := i + 1
		for j < len(entries) && volLogNamespaceOp(entries[j].Op) == ns {
			j++
		}
		var m map[string]int
		var err error
		if ns {
			m, err = volLogApplyNS(ctx, sandboxID, mountID, entries[i:j])
		} else {
			m, err = volLogApplyFiles(ctx, sandboxID, mountID, entries[i:j])
		}
		for k, v := range m {
			n[k] += v
		}
		if err != nil {
			return n, err
		}
		i = j
	}
	return n, nil
}

// volLogApplyFiles applies a run of file puts and deletes.
func volLogApplyFiles(ctx context.Context, sandboxID, mountID string, entries []volLogEntry) (n map[string]int, err error) {
	n = map[string]int{}
	t0 := time.Now()
	defer func() {
		e := ""
		if err != nil {
			e = " err=" + err.Error()
		}
		log.Printf("[perf] %s volume.logapply %s entries=%d applied=%d kept=%d skipped=%d took=%s%s",
			sandboxID, mountID, len(entries), n["applied"], n["kept"], n["skipped"], time.Since(t0).Round(time.Millisecond), e)
	}()
	c := volClient()
	gw := volGW.Load()
	if c == nil || gw == nil {
		return n, errVolUnavailable
	}
	mi, err := c.Mount(ctx, mountID, 0)
	if errors.Is(err, vold.ErrNotFound) {
		return n, errVolMountGone
	}
	if err != nil {
		return n, err
	}
	if mi.SandboxID != sandboxID || mi.Closed || mi.ReadOnly || mi.View || mi.SubPath != "" {
		n["skipped"] = len(entries)
		return n, nil // not a live read/write drive mount here: nothing to do
	}
	gen := mi.Generation
	// Not the mount gate: a sync waiting on its merge holds that, and the
	// log must not wait behind it. The apply gate keeps out a sync's apply
	// phase, a pull and an unmount.
	defer volFileGate(mountID)()
	if mi, err = c.Mount(ctx, mountID, 0); err != nil {
		return n, err
	}
	if mi.SandboxID != sandboxID || mi.Closed || mi.Generation != gen {
		return n, fmt.Errorf("%w: mount %s is not live on %s", errVolMountGone, mountID, sandboxID)
	}
	// Commits are held only around each step's record and its renames or
	// removals (stepHold), never while the copies are staged: a writer's own
	// commits are what everyone else waits for. M may be a commit behind by
	// the time a step runs; the guarded renames and removals compare against
	// the guest's own stat, so a change the guest made meanwhile stays.
	holder := fmt.Sprintf("log:%d", volLogHolds.Add(1))
	hold := func(ctx context.Context) (func(), error) {
		// Its own deadline and a short lease: a hold whose answer was lost
		// (the caller's deadline) must not keep the writer's commits waiting
		// for vold's full MaxHold.
		hctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		if err := c.HoldAs(hctx, mountID, gen, holder, volLogHoldLease); err != nil {
			rctx, rcancel := context.WithTimeout(context.Background(), 5*time.Second)
			_ = c.HoldAs(rctx, mountID, gen, holder, 0)
			rcancel()
			return nil, fmt.Errorf("logapply: hold commits: %w", err)
		}
		return func() {
			rctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = c.HoldAs(rctx, mountID, gen, holder, 0)
		}, nil
	}
	st := gw.BlockStore()
	mIdx, err := volimg.LoadIndex(ctx, st, mi.OrgID, mi.VolumeID, volimgRef(mi.BaseRef))
	if err != nil {
		return n, fmt.Errorf("logapply: mount index: %w", err)
	}
	effs := volLogFold(entries)
	var paths []string
	for _, e := range effs {
		paths = append(paths, e.Path)
		if d := volimg.ParentOf(e.Path); d != "" {
			paths = append(paths, d)
		}
	}
	g := volGuestFS{sandboxID: sandboxID, root: mi.MountPath, stepHold: hold}
	g.noReplace = volGuestNoReplace(ctx, sandboxID)
	locals, err := g.statAll(ctx, paths)
	if err != nil {
		return n, err
	}
	synced, _ := volSynced.LoadOrStore(mountID, map[string]volSyncedFile{})
	done := synced.(map[string]volSyncedFile)

	type src struct {
		idx *volimg.Index
		img *volimg.ImageMap
	}
	srcs := map[string]*src{}
	source := func(ref vold.CommitRef) (*src, error) {
		if s := srcs[ref.CommitID]; s != nil {
			return s, nil
		}
		idx, err := volimg.LoadIndex(ctx, st, mi.OrgID, mi.VolumeID, volimgRef(ref))
		if err != nil {
			return nil, err
		}
		img, err := volimg.LoadImage(ctx, st, mi.OrgID, mi.VolumeID, volimgRef(ref))
		if err != nil {
			return nil, err
		}
		s := &src{idx: idx, img: img}
		srcs[ref.CommitID] = s
		return s, nil
	}

	var dels []volGuardOp
	delRec := map[string]volLogRec{}
	staged := map[string][]volStageItem{} // commitID -> items
	refs := map[string]vold.CommitRef{}
	for _, e := range effs {
		if e.skip {
			n["skipped"]++
			continue
		}
		local := locals[e.Path]
		// The version the guest holds now, when it is one we know.
		cur, known := "", false
		mE, inM, lerr := mIdx.Lookup(ctx, e.Path)
		if lerr != nil {
			return n, fmt.Errorf("logapply: mount index: %w", lerr)
		}
		if !inM {
			mE = nil
		}
		if d, ok := done[e.Path]; ok && local.raw != "" && local.raw == d.raw {
			cur, known = volimg.VidString(d.vid), true
		} else if r, ok := volLogRecFor(mountID, e.Path); ok && r.op == "del" && !local.exists {
			cur, known = "", true
		} else if mE != nil && mE.Type == volimg.TypeFile && local.raw != "" && local.matches(mE) {
			cur, known = volimg.VidString(mE.Vid), true
		} else if mE == nil && !local.exists {
			cur, known = "", true
		}
		switch {
		case known && e.Op == "put" && cur == e.Vid, known && e.Op == "del" && cur == "" && !local.exists:
			continue // already there
		case !known || cur != e.base:
			n["kept"]++ // the guest's own version, or another base: the merge decides
			continue
		}
		if e.Op == "del" {
			if !local.exists || local.isDir || local.raw == "" {
				n["kept"]++
				continue
			}
			bv, _ := volimg.ParseULID(e.base)
			dels = append(dels, volGuardOp{del: true, path: e.Path, expect: local.raw})
			delRec[e.Path] = volLogRec{op: "del", vid: bv}
			continue
		}
		if d := volimg.ParentOf(e.Path); d != "" {
			if pl := locals[d]; !pl.exists || !pl.isDir || pl.isLink {
				n["kept"]++ // the directory is gone here, or not one: the merge decides
				continue
			}
		}
		if local.exists && (local.isDir || local.raw == "") {
			n["kept"]++
			continue
		}
		s, err := source(e.Commit)
		if err != nil {
			log.Printf("[host-agent] %s: logapply %s: commit %s: %v (left to the merge)", sandboxID, mountID, e.Commit.CommitID, err)
			n["skipped"]++
			continue
		}
		we, ok, err := s.idx.Lookup(ctx, e.Path)
		if err != nil || !ok || we.Type != volimg.TypeFile || volimg.VidString(we.Vid) != e.Vid || we.Nlink > 1 {
			n["skipped"]++
			continue
		}
		if volLogIsSQLite(ctx, gw, mi.OrgID, s.img, we) {
			n["skipped"]++
			continue
		}
		expect := "MISSING"
		if local.exists {
			expect = local.raw
		}
		staged[e.Commit.CommitID] = append(staged[e.Commit.CommitID], volStageItem{path: e.Path, e: we, expect: expect})
		refs[e.Commit.CommitID] = e.Commit
	}
	if len(dels) > 0 {
		// Recorded first, as copies are: a commit between a removal and its
		// record would send the removal back as this mount's own.
		gone := make([]vold.AdoptEntry, 0, len(dels))
		for _, d := range dels {
			gone = append(gone, vold.AdoptEntry{Path: d.path, Vid: volimg.VidString(delRec[d.path].vid), Gone: true})
		}
		release, err := hold(ctx)
		if err != nil {
			return n, err
		}
		if err := c.Adopt(ctx, mountID, gen, gone); err != nil {
			release()
			return n, fmt.Errorf("logapply: record removals: %w", err)
		}
		res, err := g.guarded(ctx, dels)
		release()
		if err != nil {
			return n, err
		}
		applied := map[string]volLogRec{}
		for i, r := range res {
			if r.done {
				n["applied"]++
				applied[dels[i].path] = delRec[dels[i].path]
				delete(done, dels[i].path)
			} else {
				n["kept"]++
			}
		}
		for p := range applied {
			r := applied[p]
			r.at = time.Now()
			applied[p] = r
		}
		volLogNote(mountID, applied)
	}
	ids := make([]string, 0, len(staged))
	for id := range staged {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		items := staged[id]
		s, _ := source(refs[id])
		for i := 0; i < len(items); {
			j := i + 1
			for size := items[i].e.Size; j < len(items) && j-i < volSyncChunkFiles && size+items[j].e.Size <= volSyncChunkBytes; j++ {
				size += items[j].e.Size
			}
			cn, err := g.applyChunk(ctx, c, mi, items[i:j], func(e *volimg.Entry, w io.Writer) error {
				return gw.Read(ctx, mi.OrgID, s.img, e, 0, int64(e.Size), w)
			}, done)
			n["applied"], n["kept"] = n["applied"]+cn.applied, n["kept"]+cn.kept
			if err != nil {
				return n, err
			}
			recs := map[string]volLogRec{}
			for _, it := range items[i:j] {
				if d, ok := done[it.path]; ok && d.vid == it.e.Vid {
					recs[it.path] = volLogRec{op: "put", vid: it.e.Vid, at: time.Now()}
				}
			}
			volLogNote(mountID, recs)
			i = j
		}
	}
	return n, nil
}

// volLogIsSQLite reports a file that reads as a SQLite database: those go
// whole, with their sidecars, through the merge and the sync.
func volLogIsSQLite(ctx context.Context, gw interface {
	Read(context.Context, string, *volimg.ImageMap, *volimg.Entry, int64, int64, io.Writer) error
}, org string, img *volimg.ImageMap, e *volimg.Entry) bool {
	if e.Size < 100 {
		return false
	}
	var b bytes.Buffer
	if err := gw.Read(ctx, org, img, e, 0, 16, &b); err != nil {
		return true // unreadable here: left to the merge
	}
	return strings.HasPrefix(b.String(), "SQLite format 3\x00")
}

// volLogNeverFast names files that only ever go through the merge: anything
// in a git directory (its files move together: index, refs, logs, packs)
// and anything named like a SQLite database, sidecar or not. Whole-family
// and multi-file consistency is the merge's job; the log is per file.
func volLogNeverFast(p string) bool {
	if p == ".git" || strings.HasPrefix(p, ".git/") || strings.Contains(p, "/.git/") {
		return true
	}
	b := strings.ToLower(volimg.BaseOf(p))
	for _, ext := range []string{".db", ".sqlite", ".sqlite3", ".db3"} {
		if strings.HasSuffix(b, ext) {
			return true
		}
	}
	return false
}
