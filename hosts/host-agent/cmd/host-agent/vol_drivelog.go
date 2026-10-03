package main

// The drive change log (behind the control plane's per-volume flag, policy
// DriveLog): a fast lane beside the merge for ordinary closed files.
//
// Writer: a durable commit's own file creates, replaces and deletes go to the
// volume's ordered log on the control plane (volLogChanges here, the append
// in vold/drivelog.go). Only what is safe to replay file by file is logged:
// a regular file the commit wrote itself (not a sync's adopted copy), under a
// directory its base already had, that was a regular file or absent before,
// and is not part of a SQLite database. Directories, links, type changes,
// whole-tree removals, hard links and SQLite families are left to the merge.
//
// Receiver: the control plane sends every other live mount volume.logapply.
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
	"fmt"
	"io"
	"net/http"
	"net/url"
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
	// Paths this commit touches, and the directories it removes or makes: a
	// file under either is part of a tree change the merge has to decide.
	// A path can come with both a delete and an entry: a file replaced by a
	// new inode (an atomic save, or a sync's copy renamed into place) drops
	// the old inode's row and adds the new one. That is a replace, never a
	// delete: logged as one, every mount that still had the old version
	// removed a file its writer had only rewritten.
	touched := map[string]*volimg.EntryOp{}
	written := map[string]bool{}
	treeChange := map[string]bool{}
	for i := range ops {
		op := &ops[i]
		p := op.Path
		if op.Entry != nil {
			p = op.Entry.Path
			if !op.Del {
				written[p] = true
			}
		}
		touched[p] = op
		if op.Del {
			if b := lookup(p); b != nil && b.Type == volimg.TypeDir {
				treeChange[p] = true
			}
		} else if op.Entry != nil && op.Entry.Type == volimg.TypeDir {
			if b := lookup(p); b == nil || b.Type != volimg.TypeDir {
				treeChange[p] = true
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
	sqlite := func(p string) bool {
		if _, ok := volimg.SQLiteSidecar(p); ok || volLogNeverFast(p) {
			return true
		}
		for _, s := range []string{"-wal", "-journal"} {
			if _, ok := touched[p+s]; ok {
				return true
			}
			if lookup(p+s) != nil {
				return true
			}
		}
		return false
	}
	var out []vold.LogChange
	for i := range ops {
		op := &ops[i]
		p := op.Path
		if op.Entry != nil {
			p = op.Entry.Path
		}
		if p == "" || !volimg.ValidIndexPath(p) || volimg.IsTransient(p) || underTreeChange(p) {
			continue
		}
		if parent := volimg.ParentOf(p); parent != "" {
			if pe := lookup(parent); pe == nil || pe.Type != volimg.TypeDir {
				continue // a new parent: the merge makes the directory
			}
		}
		b := lookup(p)
		if b != nil && (b.Type != volimg.TypeFile || b.Nlink > 1) {
			continue // a type change or a hard link
		}
		if sqlite(p) {
			continue
		}
		if op.Del || op.Entry == nil {
			if b == nil || gone[p] || written[p] {
				continue // nothing was there, or a sync removed it: not this mount's delete
			}
			out = append(out, vold.LogChange{Path: p, Op: "del", BaseVid: volimg.VidString(b.Vid)})
		} else {
			e := op.Entry
			if e.Type != volimg.TypeFile || e.Vid != own || e.Nlink > 1 {
				continue // not a plain file, or a copy a sync adopted
			}
			lc := vold.LogChange{Path: p, Op: "put", Vid: volimg.VidString(e.Vid), Size: int64(e.Size)}
			if b != nil {
				lc.BaseVid = volimg.VidString(b.Vid)
			}
			out = append(out, lc)
		}
		if len(out) > volLogMaxChanges {
			return nil
		}
	}
	return out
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

// volLogRestored: mounts whose persisted records this process has loaded.
var volLogRestored sync.Map

// volLogRestore loads, once per mount per process, the log-applied records
// vold kept (written before each apply's renames), so a host agent restarted
// between an apply and head catching up still holds a sync back from putting
// head's older copy over it. Records this process noted since are newer and win.
func volLogRestore(mi vold.MountInfo) {
	if _, loaded := volLogRestored.LoadOrStore(mi.MountID, true); loaded {
		return
	}
	recs := map[string]volLogRec{}
	for _, e := range mi.LogApplied {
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
	volLogMu.Lock()
	defer volLogMu.Unlock()
	if len(recs) == 0 {
		return
	}
	m := volLogRecs[mi.MountID]
	if m == nil {
		m = map[string]volLogRec{}
		volLogRecs[mi.MountID] = m
	}
	for p, r := range recs {
		if _, have := m[p]; !have {
			m[p] = r
		}
	}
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
