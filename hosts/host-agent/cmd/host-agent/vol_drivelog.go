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

// The control plane checks each entry's paths and every parent folder of
// them, and refuses an append whose paths and parent folders come to more
// than this many, or this many bytes (driveLog.ts DRIVE_LOG_MAX_PATH_KEYS,
// DRIVE_LOG_MAX_PATH_BYTES). A commit over either is left to the merge whole.
const (
	volLogMaxPathKeys  = 32000
	volLogMaxPathBytes = 8 << 20
)

// volLogWithinBudget: whether the control plane would check these changes.
func volLogWithinBudget(out []vold.LogChange) bool {
	keys, n := 0, 0
	add := func(p string) {
		keys++
		n += len(p)
		for i := 1; i < len(p); i++ {
			if p[i] == '/' {
				keys++
				n += i
			}
		}
	}
	for _, c := range out {
		add(c.Path)
		if c.Op == "mv" {
			add(c.SrcPath)
		}
	}
	return keys <= volLogMaxPathKeys && n <= volLogMaxPathBytes
}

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
	if len(out) > volLogMaxChanges || !volLogWithinBudget(out) {
		return nil
	}
	return out
}

// volLogInline fills in what a receiver needs to apply a logged small file
// or new folder without the writer's commit (vold.LogChange.Inline): a
// folder's mode, owner and mtime, and a regular file's too with its bytes,
// read from the frozen image the commit indexes. Files up to
// vold.LogInlineMax bytes, vold.LogInlineCommitMax per commit; the rest, a
// file that reads as a SQLite database, and one the image cannot answer for
// go without, through the commit as before.
func volLogInline(ctx context.Context, img vold.ImageView, ops []volimg.EntryOp, changes []vold.LogChange) {
	if len(changes) == 0 || img == nil {
		return
	}
	ents := make(map[string]*volimg.Entry, len(ops))
	for i := range ops {
		if !ops[i].Del && ops[i].Entry != nil {
			ents[ops[i].Entry.Path] = ops[i].Entry
		}
	}
	budget := uint64(vold.LogInlineCommitMax)
	guard := volImageGuard(ctx, img)
	for i := range changes {
		c := &changes[i]
		e := ents[c.Path]
		if e == nil || volimg.VidString(e.Vid) != c.Vid {
			continue
		}
		switch {
		case c.Op == "mkdir" && e.Type == volimg.TypeDir:
			c.Inline, c.Mode, c.UID, c.GID, c.MtimeNs = true, e.Mode, e.UID, e.GID, e.MtimeNs
		case c.Op == "put" && e.Type == volimg.TypeFile && e.Nlink <= 1 && e.Size <= vold.LogInlineMax && e.Size <= budget && uint64(c.Size) == e.Size:
			data, holes, err := volReadSmall(ctx, img, guard, e)
			if err != nil || bytes.HasPrefix(data, []byte(volSQLiteMagic)) {
				continue
			}
			budget -= e.Size
			c.Inline, c.Mode, c.UID, c.GID, c.MtimeNs, c.Holes, c.Data = true, e.Mode, e.UID, e.GID, e.MtimeNs, holes, data
		}
	}
}

const volSQLiteMagic = "SQLite format 3\x00"

// volLogPublishable drops from a commit's change log every change the ext4
// guard refuses to publish (volimg.Ext4Guard.Publishable): an encrypted
// entry, anything inside an encrypted or case-folded directory, a file whose
// bytes the host cannot read. The other mounts get none of it from the log,
// and the sync and the merge refuse it the same way.
func volLogPublishable(ctx context.Context, img vold.ImageView, base *volimg.Index, ops []volimg.EntryOp, changes []vold.LogChange) []vold.LogChange {
	if len(changes) == 0 || img == nil {
		return changes
	}
	guard := volImageGuard(ctx, img)
	ents := make(map[string]*volimg.Entry, len(ops))
	for i := range ops {
		if !ops[i].Del && ops[i].Entry != nil {
			ents[ops[i].Entry.Path] = ops[i].Entry
		}
	}
	return volPublishable(ctx, guard, func(p string) *volimg.Entry {
		if e := ents[p]; e != nil {
			return e
		}
		if base != nil {
			if e, ok, err := base.Lookup(ctx, p); err == nil && ok {
				return e
			}
		}
		return nil
	}, changes, func(c vold.LogChange) (string, string, *volimg.Entry) {
		var e *volimg.Entry
		if c.Op != "del" && c.Op != "rmdir" {
			e = ents[c.Path]
		}
		return c.Path, c.SrcPath, e
	})
}

// volPublishable keeps the changes guard lets the host publish: what each
// names (at, from, and the version it puts, nil for a delete), checked with
// its parent directories (dir looks an entry up in the version the change
// comes from). A guard of an image without the features costs no read but
// for a file without extents.
func volPublishable[C any](ctx context.Context, guard *volimg.Ext4Guard, dir func(string) *volimg.Entry, changes []C, of func(C) (at, from string, e *volimg.Entry)) []C {
	out := changes[:0]
	dirs := map[string]error{}
	parent := func(p string) error {
		if !guard.Folders() {
			return nil // no directory flag to read: no lookup
		}
		d := volimg.ParentOf(p)
		if err, ok := dirs[d]; ok {
			return err
		}
		err := guard.Publishable(nil, dir(d))
		dirs[d] = err
		return err
	}
	dropped := 0
	var first error
	for _, c := range changes {
		at, from, e := of(c)
		err := guard.Publishable(e, nil)
		if err == nil {
			err = parent(at)
		}
		if err == nil && from != "" {
			err = parent(from)
		}
		if err != nil {
			if first == nil {
				first = err
			}
			dropped++
			continue
		}
		out = append(out, c)
	}
	if dropped > 0 {
		log.Printf("[host-agent] %d changes not published: %v", dropped, first)
	}
	return out
}

// volImageGuard is the ext4 guard (volimg.Ext4Guard) of a frozen image.
func volImageGuard(ctx context.Context, img vold.ImageView) *volimg.Ext4Guard {
	return volimg.NewExt4Guard(func(off int64, p []byte) error { return img.ReadAt(ctx, p, off) }, img.Size())
}

// volReadSmall reads a small file's bytes from a frozen image by its
// extents (a hole reads as zeros, as the gateway reads it). holes: some of
// the file is unallocated.
func volReadSmall(ctx context.Context, img vold.ImageView, guard *volimg.Ext4Guard, e *volimg.Entry) (data []byte, holes bool, err error) {
	// A file kept inside its inode (inline_data) or as ciphertext (encrypt)
	// is never published: its extents would give zeros or garbage. It goes
	// through the commit, whose merge and readers refuse it by name.
	if err := guard.Content(e); err != nil {
		return nil, false, err
	}
	buf := make([]byte, e.Size)
	var alloc uint64
	for _, x := range e.Extents {
		alloc += x.Len
		if x.FileOff >= e.Size {
			continue
		}
		n := x.Len
		if rest := e.Size - x.FileOff; n > rest {
			n = rest
		}
		if end := x.ImageOff + n; end < x.ImageOff || end > uint64(img.Size()) {
			// The index describes a guest-written image: never trust an
			// extent to lie inside it.
			return nil, false, fmt.Errorf("extent of %s outside the image", e.Path)
		}
		if err := img.ReadAt(ctx, buf[x.FileOff:x.FileOff+n], int64(x.ImageOff)); err != nil {
			return nil, false, err
		}
	}
	return buf, alloc < e.Size, nil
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
	// CommitSubPath: the writer is a sub_path mount, whose commit is indexed
	// from that subdir down. Path and SrcPath are volume-absolute; look them
	// up in the commit through commitPath.
	CommitSubPath string `json:"commitSubPath,omitempty"`
	// mv: where the file was, and its version there.
	SrcPath    string `json:"srcPath,omitempty"`
	SrcBaseVid string `json:"srcBaseVid,omitempty"`
	// At is when the entry was appended (unix ms; 0 from an older control
	// plane): what the receiver's [perf] line measures its lag from.
	At int64 `json:"at,omitempty"`
	// Inline (vold.LogChange.Inline): a put with its bytes and metadata, a
	// mkdir with its metadata. Applied without the writer's commit, which
	// may not be recorded yet. An older control plane never sends it.
	Inline  bool   `json:"inline,omitempty"`
	Mode    uint32 `json:"mode,omitempty"`
	UID     uint32 `json:"uid,omitempty"`
	GID     uint32 `json:"gid,omitempty"`
	MtimeNs int64  `json:"mtimeNs,string,omitempty"` // a string: past 2^53
	Holes   bool   `json:"holes,omitempty"`
	Data    []byte `json:"data,omitempty"`
	// StreamVid: a commit's entry that is a stream row of this version again
	// (the sequencer stream, vol_seq.go): a mount holding that version
	// exactly holds this one, and only relabels its copy.
	StreamVid string `json:"streamVid,omitempty"`
}

// commitPath is where the writer's commit holds the log path p. A sub_path
// writer's commit is rooted at its subdir: the subdir is cut off, so a path
// is never looked up as it is in an index where a nested folder of the same
// name could hold the same vid. ok is false for a path outside the subdir.
func (e volLogEntry) commitPath(p string) (string, bool) {
	if e.CommitSubPath == "" {
		return p, true
	}
	rest, ok := strings.CutPrefix(p, e.CommitSubPath+"/")
	return rest, ok && rest != ""
}

// volLogWriterEntry is the entry's version in its writer's commit index
// (idx), found at commitPath; nil when the commit holds something else
// there, or nothing.
func volLogWriterEntry(ctx context.Context, idx *volimg.Index, e volLogEntry) *volimg.Entry {
	at, under := e.commitPath(e.Path)
	if !under {
		return nil
	}
	we, ok, err := idx.Lookup(ctx, at)
	if err != nil || !ok || volimg.VidString(we.Vid) != e.Vid {
		return nil
	}
	return we
}

// inlineEntry is the writer's version an inline entry describes, as the
// writer's index has it (what a sync stages: type, mode, owner, size, mtime,
// holes, vid); nil when the entry is not inline or does not hold together.
func (e volLogEntry) inlineEntry() *volimg.Entry {
	if !e.Inline {
		return nil
	}
	vid, err := volimg.ParseULID(e.Vid)
	if err != nil {
		return nil
	}
	we := &volimg.Entry{Path: e.Path, Mode: e.Mode, UID: e.UID, GID: e.GID, MtimeNs: e.MtimeNs, Nlink: 1, Vid: vid}
	switch e.Op {
	case "mkdir":
		we.Type = volimg.TypeDir
	case "put":
		if e.Size < 0 || e.Size > vold.LogInlineMax || int64(len(e.Data)) != e.Size {
			return nil
		}
		we.Type, we.Size = volimg.TypeFile, uint64(e.Size)
		if !e.Holes && e.Size > 0 {
			we.Extents = []volimg.Extent{{Len: uint64(e.Size)}}
		}
	default:
		return nil
	}
	return we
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
	if h := volLogAppliedHead(mountID); h != "" {
		// The head this mount's newest sync applied: the control plane
		// serves no row whose commit it holds (vol_logsettle.go).
		p += "&applied=" + url.QueryEscape(h)
	}
	cctx, cancel := context.WithTimeout(ctx, volLogReadTimeout)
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
	b, err := io.ReadAll(io.LimitReader(resp.Body, 16<<20))
	if resp.StatusCode >= 300 {
		return out, &httpStatusError{status: resp.StatusCode, body: string(b)}
	}
	if err != nil {
		// A body cut off by the read's deadline is a read that timed out,
		// not a malformed page.
		return out, fmt.Errorf("read log page: %w", err)
	}
	return out, json.Unmarshal(b, &out)
}

const volLogPageSize = 500

// volLogReadTimeout bounds one page read of the log (a variable for tests).
var volLogReadTimeout = 15 * time.Second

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

// volLogRun is a mount's running volume.logapply. again: another command
// arrived while it ran; carried: the rows its own command and those others
// carried (vol_logapply.go volLogRun.keep), which a round applies instead of
// reading the log when they follow on from its cursor. Under volLogMu.
type volLogRun struct {
	again    bool
	carried  []volLogCarried
	carriedN int // entries held in carried
	carriedB int // inline bytes held in carried
}

// volLogCarried is one command's rows: every entry the log serves this mount
// after prev, up to last.
type volLogCarried struct {
	prev, last int64
	entries    []volLogEntry
	bytes      int
}

var volLogHolds atomic.Uint64

// volLogHoldClock is the time a sync judges the log's records by. Against an
// earlier head's image (HeadResp.Behind: the head's own is still being
// derived) a record never runs out: that image may predate the writer's
// commit the log applied ahead of it, however long ago, and taking it would
// roll the file back, or remove it, until the next sync. The record holds
// until an image that has the version (or a newer one) is served.
func volLogHoldClock(now time.Time, behind bool) time.Time {
	if behind {
		return time.Time{}
	}
	return now
}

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
	for p, r := range recs {
		if r.op == "del" {
			volSeqHostGone(mountID, p, r.vid)
		} else {
			volSeqHostNoted(mountID, p, r.vid)
		}
	}
	volLogNoteRecs(mountID, recs)
}

// volLogNoteRecs keeps the records (volLogNote without telling the stream).
func volLogNoteRecs(mountID string, recs map[string]volLogRec) {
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
