package volimg

import (
	"bytes"
	"context"
	"fmt"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"
)

// Merge reasons (contract 4.1 CommitResult).
const (
	ReasonNewerRemoteReplaced = "newer_remote_replaced"
	ReasonResurrected         = "resurrected"
	ReasonTypeChange          = "type_change"
	ReasonDeleteLost          = "delete_lost_to_newer_remote"
	ReasonDirKeptUnseen       = "dir_kept_unseen_children"
	// ReasonConflictCopy: a drive-mode job and another commit both changed a
	// file; the newer write keeps the path and the older version is kept
	// beside it, at the reported path. Every version a conflict displaces
	// gets one, however many the path has already: a merge runs long after
	// the write was acknowledged, so there is no writer left to refuse, and
	// a version dropped here was lost with no trace once its commit aged out
	// of history. (Older commits may carry "conflict_copy_limit" skips from
	// when a path kept at most 3 copies.)
	ReasonConflictCopy = "conflict_copy"
)

// MaxReports caps each report list; the count keeps going.
const MaxReports = 1000

// Report is one overwritten or skipped path, absolute ("/a/b").
type Report struct {
	Path   string `json:"path"`
	Reason string `json:"reason"`
}

// Tree is the read surface the planner needs; *Index implements it.
type Tree interface {
	Lookup(ctx context.Context, path string) (*Entry, bool, error)
	Children(ctx context.Context, dir, after string, limit int) ([]Entry, error)
}

// ActionKind is what the executor must do to the head image.
type ActionKind int

const (
	// ActRemove removes Path and everything under it.
	ActRemove ActionKind = iota
	// ActPut writes Entry at Path. For a file or symlink the content comes
	// from the side image (Entry.Extents point into it). An existing non-dir
	// at Path is replaced; an existing dir is replaced only by a dir, and then
	// only its own metadata.
	ActPut
	// ActMove renames the head's non-dir at Path to Dst (a drive-mode
	// conflict copy of a version the job displaces). Entry is it at Dst.
	ActMove
)

// Action is one step of a merge plan, in execution order.
type Action struct {
	Kind  ActionKind
	Path  string // head path (subPath already applied)
	Dst   string // ActMove only
	Entry *Entry // ActPut: M's entry with Path rewritten, M's vid kept
}

// Plan is the planner output for one job.
type Plan struct {
	Actions          []Action
	Overwritten      []Report
	Skipped          []Report
	OverwrittenCount int
	SkippedCount     int
	// OverwrittenKeys and SkippedKeys name, for every report (counted
	// ones past MaxReports too), the change it came from: its path relative
	// to the job's subPath ("" when none). A folded job (PlanOpts.SideVids)
	// hands each report to the commit that made that change.
	OverwrittenKeys, SkippedKeys []string
	// OwnCount is how many of the job's writes carry one of its own vids
	// (PlanOpts.SideVid, SideVids, OwnVids); ForeignCount how many were
	// not applied as another version's copy (PlanOpts.SideVid). A side
	// commit with foreign writes and no own one is not a mount's commit as
	// made: see PlanOpts.own.
	OwnCount, ForeignCount int
	key                    string
}

func (p *Plan) over(path, reason string) {
	p.OverwrittenCount++
	p.OverwrittenKeys = append(p.OverwrittenKeys, p.key)
	if len(p.Overwritten) < MaxReports {
		p.Overwritten = append(p.Overwritten, Report{Path: "/" + path, Reason: reason})
	}
}

func (p *Plan) skip(path, reason string) {
	p.SkippedCount++
	p.SkippedKeys = append(p.SkippedKeys, p.key)
	if len(p.Skipped) < MaxReports {
		p.Skipped = append(p.Skipped, Report{Path: "/" + path, Reason: reason})
	}
}

// HeadView is the head tree as the merge mutates it: an overlay of puts and
// removed subtrees over an immutable base. Jobs of one batch run against the
// same view in FIFO order, so a later job sees (and wins over) earlier ones.
type HeadView struct {
	base    Tree
	puts    map[string]*Entry
	removed map[string]bool // subtree roots removed from base
}

// NewHeadView wraps the head index.
func NewHeadView(base Tree) *HeadView {
	return &HeadView{base: base, puts: map[string]*Entry{}, removed: map[string]bool{}}
}

func (h *HeadView) baseHidden(p string) bool {
	for q := p; ; q = ParentOf(q) {
		if h.removed[q] {
			return true
		}
		if q == "" {
			return false
		}
	}
}

// Lookup resolves p in the current view.
func (h *HeadView) Lookup(ctx context.Context, p string) (*Entry, bool, error) {
	if e, ok := h.puts[p]; ok {
		return e, true, nil
	}
	// A put of a non-dir ancestor hides everything the base had below it.
	for q := ParentOf(p); ; q = ParentOf(q) {
		if e, ok := h.puts[q]; ok && e.Type != TypeDir {
			return nil, false, nil
		}
		if q == "" {
			break
		}
	}
	if h.baseHidden(p) {
		return nil, false, nil
	}
	return h.base.Lookup(ctx, p)
}

// Children lists the direct children of dir in the current view (all of them).
func (h *HeadView) Children(ctx context.Context, dir, _ string, _ int) ([]Entry, error) {
	var out []Entry
	seen := map[string]bool{}
	if d, ok, err := h.Lookup(ctx, dir); err != nil {
		return nil, err
	} else if !ok || d.Type != TypeDir {
		return nil, nil
	}
	if !h.baseHidden(dir) {
		kids, err := h.base.Children(ctx, dir, "", 0)
		if err != nil {
			return nil, err
		}
		for _, k := range kids {
			if h.removed[k.Path] {
				continue
			}
			if e, ok := h.puts[k.Path]; ok {
				out = append(out, *e)
			} else {
				out = append(out, k)
			}
			seen[k.Path] = true
		}
	}
	for p, e := range h.puts {
		if !seen[p] && p != "" && ParentOf(p) == dir {
			out = append(out, *e)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out, nil
}

// descendants lists every path under p in the view, deepest last.
func (h *HeadView) descendants(ctx context.Context, p string) ([]string, error) {
	var out []string
	var walk func(string) error
	walk = func(d string) error {
		kids, err := h.Children(ctx, d, "", 0)
		if err != nil {
			return err
		}
		for _, k := range kids {
			out = append(out, k.Path)
			if k.Type == TypeDir {
				if err := walk(k.Path); err != nil {
					return err
				}
			}
		}
		return nil
	}
	return out, walk(p)
}

func (h *HeadView) remove(p string) {
	for q := range h.puts {
		if IsUnder(q, p) {
			delete(h.puts, q)
		}
	}
	h.removed[p] = true
}

func (h *HeadView) put(e *Entry) {
	if old, ok := h.puts[e.Path]; ok && old.Type == TypeDir && e.Type != TypeDir {
		h.remove(e.Path)
	}
	h.puts[e.Path] = e
}

// Puts returns the overlay (for tests and index writing).
func (h *HeadView) Puts() map[string]*Entry { return h.puts }

// Removed returns the removed subtree roots.
func (h *HeadView) Removed() map[string]bool { return h.removed }

// PlanJob plans one side commit onto the view (contract 8.2): deletes
// deepest-first, then writes shallowest-first, reporting what it overwrote or
// refused. changes is Diff(B, M) with paths relative to the job's subPath; b
// and m are B and M (relative), the view is the full-volume head.
func PlanJob(ctx context.Context, h *HeadView, b, m Tree, changes []Change, subPath string) (*Plan, error) {
	return PlanJobOpts(ctx, h, b, m, changes, subPath, PlanOpts{})
}

// PlanOpts are the per-job merge policies.
type PlanOpts struct {
	// SideVid is the vid the side commit gives what it wrote itself. A file
	// entry carrying another vid is a version the mount copied in from head
	// (a drive-mode sync): it is never applied, so a copy can never replace
	// what head holds now. The zero vid turns the rule off.
	SideVid [16]byte
	// SideVids (drive mode), when set, replaces SideVid: the job is a chain
	// of one mount's consecutive side commits folded into one apply, oldest
	// first, each computed against the one before it. An entry carrying any
	// of their vids is the mount's own; any other vid is a copy. BaseVid is
	// the first one's base, Given and Removed are the chain's.
	SideVids [][16]byte
	// OwnVids are more vids the side commit's own writes carry: the mount's
	// earlier commits the side holds unmerged. A commit the mount resubmits
	// after its merge job failed is a copy of an earlier commit's image
	// under a new id, so its entries keep the vids they were written with.
	// Read as copies, every file of it was dropped and the job still merged.
	OwnVids [][16]byte
	// KeepBoth (drive mode): a file both this job and another commit changed
	// since the job's base keeps the newer write at its path (see
	// writeTime), and the older version is kept beside it as one conflict
	// copy.
	KeepBoth bool
	// BaseVid is the vid of the commit the job was computed against: its
	// writes all happened after it (the lower bound of writeTime).
	BaseVid [16]byte
	// BaseOwn (drive mode): that commit is the mount's own one before, so a
	// version with BaseVid is one that this mount wrote.
	BaseOwn bool
	// Given (drive mode) is the head the job's mount last synced to (nil:
	// none). A directory or symlink the side holds exactly as given (the
	// same mode and owner, or the same target) is the sync's copy, not the
	// user's change: applied, a copy of a directory another mount has since
	// removed brought it back, and a copy of a link another mount has since
	// repointed replaced or conflicted with the newer link. Files need no
	// such rule: a copied file keeps head's vid (SideVid).
	Given Tree
	// SameSQLite reports whether the job's version of a SQLite database (M)
	// holds the same committed content as the version it was given (B): a
	// connection that only read it checkpointed its WAL or rolled back its
	// hot journal. nil: never.
	SameSQLite func(ctx context.Context, b, m SQLiteEntries) (bool, error)
	// SQLiteOpens (drive mode) reports whether a version of the job's reads as a
	// whole database (volimg.SQLiteOpens). false: not, or it is not known. nil:
	// every version does.
	SQLiteOpens func(ctx context.Context, m SQLiteEntries) (bool, error)
	// SameSQLiteHead reports whether head's version of a SQLite database (h,
	// head's paths) holds the same committed content as the job's base (b).
	// Head then made no transaction since the base: the members differ
	// only by a checkpoint or a hot journal, like the base's own hot
	// journal, which head never took because that job made no transaction.
	// nil: never.
	SameSQLiteHead func(ctx context.Context, b, h SQLiteEntries) (bool, error)
	// SameBytes (drive mode) reports whether two regular files of the same
	// size hold the same bytes. Each is head's (as the batch has it now) or,
	// with Side, this job's. A version equal to the one kept at the path, or
	// to a copy already kept, gets no conflict copy of its own. nil: never.
	SameBytes func(ctx context.Context, a, b FileRef) (bool, error)
	// IsLog reports whether a file with the name of a database's -wal or
	// -journal is one (IsSQLiteLog), and not another file of that name. nil:
	// always.
	IsLog func(ctx context.Context, f FileRef) (bool, error)
	// Removed (drive mode) are copies the job's mount placed (another
	// commit's version, Vid) and removed before any of its commits indexed
	// them, so the job's diff cannot show the removal. Each is removed from
	// head only while head holds exactly that version at the path (R7);
	// anything else there is a newer change and stays.
	Removed []RemovedCopy
}

// RemovedCopy is one PlanOpts.Removed entry (Path relative to the job's
// subPath).
type RemovedCopy struct {
	Path string
	Vid  [16]byte
}

// FileRef is a file version for SameBytes and IsLog: head's, or with Side,
// the job's own.
type FileRef struct {
	E    *Entry
	Side bool
}

// SQLiteEntries is one side's version of a SQLite database: the database,
// its WAL and its journal (nil: absent). Path is the database's path, and
// every path is the job's (relative to its sub_path).
type SQLiteEntries struct {
	Path             string
	DB, WAL, Journal *Entry
}

// own reports whether v is a vid the job's side commit (or folded chain)
// gives what it wrote itself; with no side vid at all, every vid is.
func (o *PlanOpts) own(v [16]byte) bool {
	if len(o.SideVids) > 0 {
		return o.isSide(v)
	}
	return o.SideVid == ([16]byte{}) || v == o.SideVid || o.ownExtra(v)
}

// isSide reports whether v is exactly a side vid of the job.
func (o *PlanOpts) isSide(v [16]byte) bool {
	if o.ownExtra(v) {
		return true
	}
	if len(o.SideVids) == 0 {
		return o.SideVid != ([16]byte{}) && v == o.SideVid
	}
	for _, s := range o.SideVids {
		if s == v {
			return true
		}
	}
	return false
}

// ownExtra reports whether v is one of OwnVids.
func (o *PlanOpts) ownExtra(v [16]byte) bool {
	for _, s := range o.OwnVids {
		if s == v && v != ([16]byte{}) {
			return true
		}
	}
	return false
}

// writeLo is the lower bound of writeTime for the job's own version v: the
// time of the commit v's side commit was computed against.
func (o *PlanOpts) writeLo(v [16]byte) int64 {
	for i := 1; i < len(o.SideVids); i++ {
		if o.SideVids[i] == v {
			return vidNs(o.SideVids[i-1])
		}
	}
	return vidNs(o.BaseVid)
}

// vidNs is the creation time of the commit a vid names (its ULID time), or
// 0 for a vid that is not a plausible one.
func vidNs(v [16]byte) int64 {
	ms := int64(v[0])<<40 | int64(v[1])<<32 | int64(v[2])<<24 | int64(v[3])<<16 | int64(v[4])<<8 | int64(v[5])
	if ms <= 0 || ms > 1<<43 { // zero, or past the year 2248
		return 0
	}
	return ms * 1_000_000
}

// writeTime is when a file version was written, for drive mode's
// last-write-wins: its mtime, clamped into the window its commit vouches
// for. A version in a side commit was written after the commit the side was
// computed against (lo) and before the side commit was taken on its host
// (the vid's time). An mtime outside that window was set by hand (touch -d,
// tar, cp -p) or by a guest clock that is off; the host clocks, which take
// the commits, are NTP-synced, so the window bounds any skew between
// sandboxes to how long a commit waited. The commit time alone would order
// writes only by when their mounts happened to commit.
func writeTime(e *Entry, lo int64) int64 {
	t := e.MtimeNs
	if hi := vidNs(e.Vid); hi > 0 && t > hi+999_999 {
		t = hi + 999_999 // the vid has millisecond resolution
	}
	return max(t, lo)
}

// PlanJobOpts is PlanJob with policies.
func PlanJobOpts(ctx context.Context, h *HeadView, b, m Tree, changes []Change, subPath string, o PlanOpts) (*Plan, error) {
	plan := &Plan{}
	pre := func(p string) string { return Join(subPath, p) }

	var valid []Change
	for _, c := range changes {
		// Paths come from guest-written images. One that is not clean, or
		// that leaves the job's subtree once prefixed, is never applied:
		// for a sub_path mount that subtree is the isolation boundary.
		if !ValidIndexPath(c.Path) || !IsUnder(pre(c.Path), subPath) || IsTransient(c.Path) {
			continue
		}
		valid = append(valid, c)
	}
	// SQLite databases are decided whole (sqlitefam.go), not file by file.
	fams, err := sqliteFamilies(ctx, h, b, m, valid, pre, &o)
	if err != nil {
		return nil, err
	}
	if err := o.dropLogs(ctx, h, m, pre, fams); err != nil {
		return nil, err
	}
	var dels, writes []Change
	kidChanged := map[string]bool{} // folders (job paths) a change was made in
	for _, c := range valid {
		if c.Path != "" {
			kidChanged[ParentOf(c.Path)] = true
		}
	}
	for _, c := range valid {
		if fams[c.Path] {
			continue
		}
		if db, ok := SQLiteSidecar(c.Path); ok && fams[db] {
			continue
		}
		if c.Del {
			dels = append(dels, c)
		} else {
			writes = append(writes, c)
		}
	}
	sort.SliceStable(dels, func(i, j int) bool {
		di, dj := Depth(dels[i].Path), Depth(dels[j].Path)
		if di != dj {
			return di > dj
		}
		return dels[i].Path < dels[j].Path
	})
	sort.SliceStable(writes, func(i, j int) bool {
		di, dj := Depth(writes[i].Path), Depth(writes[j].Path)
		if di != dj {
			return di < dj
		}
		return writes[i].Path < writes[j].Path
	})

	copies := &conflictCopies{h: h, plan: plan, b: b, m: m, sub: subPath, o: &o, used: map[string]bool{}}

	// SQLite databases first: what they remove or move aside goes before the
	// deletes (an rm -rf of their directory then finds it empty), what they
	// write goes after the other writes (their directory exists by then).
	var famPuts []*Entry
	keys := make([]string, 0, len(fams))
	for k := range fams {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		plan.key = k
		puts, err := planSQLite(ctx, h, b, m, plan, k, pre, copies, o)
		if err != nil {
			return nil, err
		}
		famPuts = append(famPuts, puts...)
	}

	for _, d := range dels {
		p := pre(d.Path)
		plan.key = d.Path
		if d.Path == "" {
			continue // the (sub)root is never deleted
		}
		cur, ok, err := h.Lookup(ctx, p)
		if err != nil {
			return nil, err
		}
		if !ok {
			continue // R9
		}
		if d.B.Type != TypeDir {
			if cur.Type == d.B.Type && (cur.Vid == d.B.Vid || sameLink(cur, d.B) && !madeAfter(cur, d.B)) {
				h.remove(p) // R7
				plan.Actions = append(plan.Actions, Action{Kind: ActRemove, Path: p})
			} else {
				plan.skip(p, ReasonDeleteLost) // R8
			}
			continue
		}
		if cur.Type != TypeDir {
			plan.skip(p, ReasonDeleteLost) // R8: the type differs
			continue
		}
		kids, err := h.Children(ctx, p, "", 0)
		if err != nil {
			return nil, err
		}
		if len(kids) == 0 {
			// R10, as R7/R8 for a file: only the folder this writer removed.
			// One made again (or changed) after its base is a newer change.
			ok, err := dirUnchangedSince(ctx, o, p, cur, d.B)
			if err != nil {
				return nil, err
			}
			if !ok {
				plan.skip(p, ReasonDeleteLost)
				continue
			}
			h.remove(p)
			plan.Actions = append(plan.Actions, Action{Kind: ActRemove, Path: p})
			continue
		}
		// R10: never remove what this writer did not see. Children kept by
		// R8 are already reported on their own.
		for _, k := range kids {
			rel := strings.TrimPrefix(strings.TrimPrefix(k.Path, subPath), "/")
			if _, seen, err := b.Lookup(ctx, rel); err != nil {
				return nil, err
			} else if !seen {
				plan.skip(p, ReasonDirKeptUnseen)
				break
			}
		}
	}

	if len(o.Removed) > 0 {
		inDiff := make(map[string]bool, len(valid))
		for _, c := range valid {
			inDiff[c.Path] = true
		}
		removed := make(map[string][16]byte, len(o.Removed))
		for _, r := range o.Removed {
			removed[r.Path] = r.Vid
		}
		for _, r := range o.Removed {
			plan.key = r.Path
			if r.Path == "" || !ValidIndexPath(r.Path) || IsTransient(r.Path) || inDiff[r.Path] || r.Vid == ([16]byte{}) {
				continue
			}
			if db, ok := SQLiteSidecar(r.Path); fams[r.Path] || (ok && fams[db]) {
				continue // decided whole with its database
			}
			p := pre(r.Path)
			if !IsUnder(p, subPath) {
				continue
			}
			cur, ok, err := h.Lookup(ctx, p)
			if err != nil {
				return nil, err
			}
			if !ok || cur.Type == TypeDir || cur.Vid != r.Vid {
				continue // gone already, or head moved on: that change stays
			}
			if saw, err := o.sawDatabase(ctx, h, m, r.Path, cur, pre, removed); err != nil {
				return nil, err
			} else if !saw {
				continue // head's database moved on in another of its files
			}
			h.remove(p) // R7
			plan.Actions = append(plan.Actions, Action{Kind: ActRemove, Path: p})
		}
	}

	rootMeta := func() (*Entry, error) {
		e, ok, err := m.Lookup(ctx, "")
		if err != nil || ok {
			return e, err
		}
		return &Entry{Type: TypeDir, Mode: 0o40755, Nlink: 2}, nil
	}

	ensureDir := func(a string) error {
		cur, ok, err := h.Lookup(ctx, a)
		if err != nil {
			return err
		}
		if ok && cur.Type == TypeDir {
			return nil
		}
		// Metadata comes from M when M has the dir (always, below subPath).
		var meta *Entry
		rel, inSub := strings.CutPrefix(a, subPath)
		rel = strings.TrimPrefix(rel, "/")
		if inSub && (subPath == "" || a == subPath || strings.HasPrefix(a, subPath+"/")) {
			if e, found, err := m.Lookup(ctx, rel); err != nil {
				return err
			} else if found {
				meta = e
			}
		} else {
			inSub = false
		}
		if meta == nil {
			rm, err := rootMeta()
			if err != nil {
				return err
			}
			meta = rm
		}
		d := *meta
		d.Path = a
		d.Type = TypeDir
		d.Extents = nil
		if !ok {
			// R4: resurrect the chain; report the dirs B had.
			if inSub {
				if be, had, err := b.Lookup(ctx, rel); err != nil {
					return err
				} else if had && be.Vid != ([16]byte{}) {
					plan.over(a, ReasonResurrected)
				}
			}
		} else if o.KeepBoth {
			// R5, drive mode: the non-dir is kept beside the new dir.
			if version, err := copies.whole(ctx, a, cur); err != nil {
				return err
			} else if err := copies.aside(ctx, a, version...); err != nil {
				return err
			}
		} else {
			// R5: a non-dir sits where a dir must be; the later commit wins.
			plan.over(a, ReasonTypeChange)
			h.remove(a)
			plan.Actions = append(plan.Actions, Action{Kind: ActRemove, Path: a})
		}
		h.put(&d)
		plan.Actions = append(plan.Actions, Action{Kind: ActPut, Path: a, Entry: &d})
		return nil
	}

	for i, w := range writes {
		if i%1024 == 1023 {
			// A long plan over warm pages makes no storage request: its
			// steps are progress too (a merge's lease, volgw/lease.go).
			Progressed(ctx)
		}
		p := pre(w.Path)
		plan.key = w.Path
		if o.own(w.M.Vid) {
			plan.OwnCount++
		}
		if (w.M.Type != TypeDir || o.KeepBoth) && !o.own(w.M.Vid) {
			// A copy of someone else's version, not this job's change. In
			// drive mode that includes a directory: the sync adopts the ones
			// it makes, and every directory the mount changed carries SideVid.
			// Counted: a side holding nothing but such copies is checked by
			// the caller (it may be a commit renamed from the one that wrote
			// them, whose versions were then never applied).
			plan.ForeignCount++
			continue
		}
		if o.KeepBoth && (w.M.Type == TypeDir || w.M.Type == TypeSymlink) {
			// Drive mode: a directory whose times alone moved (its children
			// changed) or a link as it was is no change of its own, and
			// neither is the sync's copy of the head it was given. Applied,
			// they brought back what another mount had since removed.
			if w.B != nil && sameCopy(w.B, w.M) {
				continue
			}
			if o.Given != nil {
				g, ok, err := o.Given.Lookup(ctx, p)
				if err != nil {
					return nil, err
				}
				// An entry the given commit holds with the job's own vid is
				// the mount's own write, never a sync's copy.
				if ok && !o.isSide(g.Vid) && sameCopy(g, w.M) {
					continue
				}
			}
		}
		if !o.KeepBoth && w.B != nil && dirTimesOnly(w.B, w.M) {
			// Git mode: the same folder as the base had, only its times
			// moved. Nothing of its own to apply: head keeps its version
			// (R12), so a folder's vid moves only when the folder itself
			// changes, and a remover's R10 still finds the version it saw.
			// Where head removed it and the job changed a child of it (the
			// child's own rules decided that), it is not brought back; a
			// child written under it does that (R4). Decided before the
			// ancestors, which it would otherwise bring back too.
			cur, ok, err := h.Lookup(ctx, p)
			if err != nil {
				return nil, err
			}
			if ok && cur.Type == TypeDir || !ok && kidChanged[w.Path] {
				continue
			}
		}
		// Ancestors, shallowest first (the root always exists).
		if p != "" {
			parts := strings.Split(p, "/")
			for i := 1; i < len(parts); i++ {
				if err := ensureDir(strings.Join(parts[:i], "/")); err != nil {
					return nil, err
				}
			}
		}
		me := *w.M
		me.Path = p
		cur, ok, err := h.Lookup(ctx, p)
		if err != nil {
			return nil, err
		}
		switch {
		case !ok:
			if w.B != nil {
				plan.over(p, ReasonResurrected) // R1
			}
		case cur.Vid == me.Vid && cur.Type == me.Type:
			continue // already there (a rerun, or the same commit twice)
		case me.Type == TypeDir && cur.Type == TypeDir:
			// R12/R13 for a dir: its own metadata only, never its children.
			// Dir mtimes churn with every child change, so this is not reported.
		case me.Type != TypeDir && cur.Type == TypeDir && o.KeepBoth:
			// R6, drive mode: the directory stays; this job's non-dir is
			// written beside it as a conflict copy.
			if err := copies.beside(ctx, p, &me); err != nil {
				return nil, err
			}
			continue
		case me.Type != TypeDir && cur.Type == TypeDir:
			// R6: the later commit wins; the dropped subtree stays in history.
			plan.over(p, ReasonTypeChange)
			desc, err := h.descendants(ctx, p)
			if err != nil {
				return nil, err
			}
			for _, d := range desc {
				plan.over(d, ReasonTypeChange)
			}
			h.remove(p)
			plan.Actions = append(plan.Actions, Action{Kind: ActRemove, Path: p})
		case me.Type == TypeDir && cur.Type != TypeDir && o.KeepBoth:
			version, err := copies.whole(ctx, p, cur)
			if err != nil {
				return nil, err
			}
			if w.B != nil && sameVersion(cur, w.B) && len(version) == 1 {
				// The job replaced this very version: no conflict. A copy of a
				// database would lack the -wal that the job has removed.
				h.remove(p)
				plan.Actions = append(plan.Actions, Action{Kind: ActRemove, Path: p})
			} else if err := copies.aside(ctx, p, version...); err != nil {
				return nil, err
			}
		case me.Type == TypeDir && cur.Type != TypeDir:
			plan.over(p, ReasonTypeChange)
			h.remove(p)
			plan.Actions = append(plan.Actions, Action{Kind: ActRemove, Path: p})
		default:
			// Both non-dirs: R2 when someone changed (or created) it after my base.
			// So does a link put over a database at head that still has its
			// -wal or -journal: the job did not remove that version of it.
			version := []*Entry{cur}
			if o.KeepBoth && me.Type != TypeFile {
				if version, err = copies.whole(ctx, p, cur); err != nil {
					return nil, err
				}
			}
			if w.B == nil || cur.Vid != w.B.Vid || cur.Type != w.B.Type || len(version) > 1 {
				if sameLink(&me, cur) {
					// The same link. A symlink has no content vid, so a copy
					// of head's link reads as this job's own; kept as a
					// conflict, the copy synced back and conflicted again.
					continue
				}
				if o.KeepBoth {
					// Drive mode, last write wins: the newer version keeps
					// the path and the older one is kept beside it, once.
					newer := writeTime(&me, o.writeLo(me.Vid)) >= writeTime(cur, 0)
					// The same bytes are no conflict: the newer write keeps
					// the path (its mode and times), and nothing is copied.
					if same, err := sameBytes(ctx, o, FileRef{E: cur}, FileRef{E: &me, Side: true}); err != nil {
						return nil, err
					} else if same {
						if newer {
							break
						}
						continue
					}
					if newer {
						if err := copies.aside(ctx, p, version...); err != nil {
							return nil, err
						}
						break
					}
					if err := copies.beside(ctx, p, &me); err != nil {
						return nil, err
					}
					continue
				}
				plan.over(p, ReasonNewerRemoteReplaced)
			}
		}
		h.put(&me)
		plan.Actions = append(plan.Actions, Action{Kind: ActPut, Path: p, Entry: &me})
	}

	plan.key = ""
	for _, e := range famPuts {
		parts := strings.Split(e.Path, "/")
		for i := 1; i < len(parts); i++ {
			if err := ensureDir(strings.Join(parts[:i], "/")); err != nil {
				return nil, err
			}
		}
		h.put(e)
		plan.Actions = append(plan.Actions, Action{Kind: ActPut, Path: e.Path, Entry: e})
	}
	return plan, nil
}

// sameLink reports whether two entries are symlinks to the same target. A
// link has no content vid: a mount's copy of head's link carries that
// mount's vid, so comparing vids made the copy read as a different link.
func sameLink(a, b *Entry) bool {
	return a.Type == TypeSymlink && b.Type == TypeSymlink && a.Target == b.Target
}

// madeAfter reports whether head's version cur was written by a commit
// taken after the one that wrote the job's version b (their vids' times; a
// vid that is not a commit's decides nothing). A link deleted and made again
// with the same target is a new version: a mount that still had the old one
// and saw head's removal of it (its sync applied it) must not remove the
// new one, which it never saw. A copy of head's link indexed with the
// mount's own vid was taken after head's version, so it still matches.
func madeAfter(cur, b *Entry) bool {
	return VidAfter(cur.Vid, b.Vid)
}

// VidAfter reports whether vid a names a commit taken after the one b
// names (their ULID times). A vid that is not a commit's decides nothing.
func VidAfter(a, b [16]byte) bool {
	c, o := vidNs(a), vidNs(b)
	return c > 0 && o > 0 && c > o
}

// dirUnchangedSince reports whether head's empty folder cur at p is the one
// a job's deletion removed (b, the job's base entry): the same version, or,
// in drive mode, none newer. A folder's vid is the last commit that changed
// its inode, so one made again after b has a newer vid.
//
// In git mode b is a head commit's entry: any other vid at head is a later
// change. In drive mode b is the mount's previous commit's, whose folders
// carry the mount's own vid once their times moved (and its merge skipped
// that as no change, so head kept its own): only a head version made after
// b, and not the one the mount was last given (Given), is newer.
func dirUnchangedSince(ctx context.Context, o PlanOpts, p string, cur, b *Entry) (bool, error) {
	if cur.Vid == b.Vid {
		return true, nil
	}
	if !o.KeepBoth {
		return false, nil
	}
	if o.Given != nil {
		g, ok, err := o.Given.Lookup(ctx, p)
		if err != nil {
			return false, err
		}
		if ok && g.Type == TypeDir && g.Vid == cur.Vid {
			return true, nil // the mount was given this version and removed it
		}
	}
	return !madeAfter(cur, b), nil
}

// sawDatabase reports whether a job's mount saw all of the SQLite database that
// head has the removed copy cur of (rel in the job): each part is among the
// copies it removed (removed, by path), or m has it. The newest rows can be in
// a -wal it never saw, and are lost without the database file.
func (o *PlanOpts) sawDatabase(ctx context.Context, h *HeadView, m Tree, rel string, cur *Entry, pre func(string) string, removed map[string][16]byte) (bool, error) {
	dbs := []string{rel}
	if db, ok := SQLiteSidecar(rel); ok {
		dbs = append(dbs, db)
	}
	for _, db := range dbs {
		if e, ok, err := h.Lookup(ctx, pre(db)); err != nil {
			return false, err
		} else if !ok || e.Type != TypeFile {
			continue // no database: rel is a file as any other
		}
		names := SQLiteMembers(db)
		for i, name := range names[:3] {
			e, ok, err := h.Lookup(ctx, pre(name))
			if err != nil {
				return false, err
			}
			if !ok || e.Vid == removed[name] {
				continue
			}
			if mine, ok, err := m.Lookup(ctx, name); err != nil {
				return false, err
			} else if ok && mine.Vid == e.Vid {
				continue
			}
			// It did not see this one. Is it of one database with rel?
			one := true
			if i > 0 {
				one, err = o.isLog(ctx, FileRef{E: e})
			}
			if one && err == nil && db != rel {
				one, err = o.isLog(ctx, FileRef{E: cur})
			}
			if err != nil || one {
				return false, err
			}
		}
	}
	return true, nil
}

// dirTimesOnly reports whether m is the folder b was, changed only in what
// moves with its children (times, size, link count): the same object (inode
// and generation: a folder removed and made again is a new one) with the
// same mode, owner and extended attributes. b and m are a job's base and
// side, entries of the same image's history, so an unchanged folder keeps
// its inode; where they are not (another image's numbering), they differ
// and the folder is applied as before.
func dirTimesOnly(b, m *Entry) bool {
	return b.Type == TypeDir && m.Type == TypeDir && b.Ino == m.Ino && b.Igen == m.Igen &&
		b.Mode == m.Mode && b.UID == m.UID && b.GID == m.GID && bytes.Equal(b.Xattrs, m.Xattrs)
}

// conflictLabel is the " (conflict …)" label a copy's name carries, and
// conflictStub one that the 255-byte name limit cut short.
var (
	conflictLabel = regexp.MustCompile(` \(conflict [^()]*\)$`)
	conflictStub  = regexp.MustCompile(` \(conflict [^()]*$`)
)

// conflictBase splits a file name into the stem and extension its conflict
// copies are named from, with every conflict label already in it removed: a
// copy of a copy is named as a copy of the original, never "x (conflict …)
// (conflict …)".
func conflictBase(name string) (stem, ext string) {
	stem = name
	if i := strings.LastIndexByte(name, '.'); i > 0 && len(name)-i <= 10 {
		stem, ext = name[:i], name[i:]
	}
	for {
		s := conflictStub.ReplaceAllString(conflictLabel.ReplaceAllString(stem, ""), "")
		if s == stem || s == "" {
			return stem, ext
		}
		stem = s
	}
}

// conflictCopies places the conflict copies of one job (drive mode).
type conflictCopies struct {
	h    *HeadView
	plan *Plan
	b, m Tree // the job's, and sub its place in the volume
	sub  string
	o    *PlanOpts
	used map[string]bool // the paths this job puts a copy at
}

// place says where the conflict copy of a version of p is: "notes (conflict
// 2026-09-27 1412).md" next to the original, dated by the version's commit,
// numbered when that name is taken, and never nested. The version is head's or
// (side) the job's: a file, or a SQLite database with its -wal and -journal
// (nil: it has none).
//
// One rule decides whether a copy that is there already is this version's
// (kept). All that SQLite would read as one with it has the version's bytes,
// and the job leaves it as it is. A vid does not say so: a commit gives all it
// writes one vid, and one that only adds to a database's -wal leaves the
// database's own as it was. Any other name with something there, or that the
// job writes to, is another version's.
//
// The copy of a database must have the vids too: two mounts can write the same
// bytes, and what is done later to the copy of one is not done to the other's
// version. A file has one copy for the same bytes, whoever wrote them: programs
// that save the same content again and again would leave one for each time.
func (c *conflictCopies) place(ctx context.Context, p string, side bool, version ...*Entry) (cp string, kept bool, err error) {
	want := [4]*Entry{}
	copy(want[:3], version)
	// look reports whether cp has the version, and whether nothing is there.
	look := func(cp string) (kept, free bool, err error) {
		if cp == p {
			return false, false, nil // p is itself a copy: its copy needs another name
		}
		names, there := SQLiteMembers(cp), [4]*Entry{}
		names[3], _ = SQLiteSidecar(cp) // cp is another database's -wal by its name
		kept, free = true, true
		for i, name := range names {
			if name == "" {
				continue
			}
			if e, ok, err := c.h.Lookup(ctx, name); err != nil {
				return false, false, err
			} else if ok {
				there[i], free = e, false
			}
			if ok, err := c.leaves(ctx, name, there[i]); err != nil || !ok {
				return false, false, err
			}
			a, b := there[i], want[i]
			kept = kept && (a == nil) == (b == nil) && (a == nil || a.Type == b.Type && a.Target == b.Target && (len(version) == 1 || a.Vid == b.Vid))
		}
		kept = kept && !free
		for i := 2; i >= 0 && kept; i-- { // the database last: it is the largest
			if want[i] != nil && want[i].Type != TypeSymlink {
				if kept, err = sameBytes(ctx, *c.o, FileRef{E: there[i]}, FileRef{E: want[i], Side: side}); err != nil {
					return false, false, err
				}
			}
		}
		return kept, free, nil
	}
	dir := ParentOf(p)
	stem, ext := conflictBase(BaseOf(p))
	prefix := Join(dir, stem+" (conflict ")
	kids, err := c.h.base.Children(ctx, dir, prefix, 64)
	if err != nil {
		return "", false, err
	}
	for i := range kids {
		cp := kids[i].Path
		if !strings.HasPrefix(cp, prefix) {
			break
		}
		if !strings.HasSuffix(cp, ")"+ext) || want[0] == nil || kids[i].Size != want[0].Size {
			continue
		}
		if kept, _, err := look(cp); err != nil || kept {
			return cp, kept, err
		}
	}
	for n := 1; ; n++ {
		cp := copyName(p, n, version)
		kept, free, err := look(cp)
		if free {
			for _, name := range SQLiteMembers(cp) {
				c.used[name] = true
			}
		}
		if err != nil || kept || free {
			return cp, kept, err
		}
	}
}

// copyName is the n-th name for a conflict copy of a version of p.
func copyName(p string, n int, version []*Entry) string {
	var vid [16]byte
	for _, e := range version {
		if e != nil {
			vid = e.Vid
			break
		}
	}
	label := "conflict " + conflictTag(vid)
	switch {
	case n > 1000:
		// Past a thousand the version id names it, numbered only when a file
		// not of this version already has that name: a copy is never written
		// over another file.
		label = "conflict " + VidString(vid)
		if n > 1001 {
			label += fmt.Sprintf(" %d", n-1000)
		}
	case n > 1:
		label += fmt.Sprintf(" %d", n)
	}
	stem, ext := conflictBase(BaseOf(p))
	suffix := " (" + label + ")" + ext
	// Shorten the stem, never the suffix: the suffix is what makes the name
	// unique.
	if over := len(stem) + len(suffix) + maxLen(sqliteSidecars[:len(version)-1]) - 255; over > 0 {
		stem = stem[:max(len(stem)-over, 0)]
	}
	return Join(ParentOf(p), stem+suffix)
}

// rel is the job's path of a path of the volume.
func (c *conflictCopies) rel(p string) string {
	return strings.TrimPrefix(strings.TrimPrefix(p, c.sub), "/")
}

// leaves reports whether the job leaves head's version at p (nil: none) as it
// is: it neither removes it nor puts one of its own there, now or later.
func (c *conflictCopies) leaves(ctx context.Context, p string, head *Entry) (bool, error) {
	if c.used[p] {
		return false, nil
	}
	rel := c.rel(p)
	for _, r := range c.o.Removed {
		if r.Path == rel {
			return false, nil
		}
	}
	now, has, err := c.m.Lookup(ctx, rel)
	if err != nil {
		return false, err
	}
	if !has {
		_, had, err := c.b.Lookup(ctx, rel)
		return !had, err
	}
	return !c.o.own(now.Vid) || sameVersion(head, now), nil
}

// dropOwn removes the conflict copy of the database p that is of the version
// (was) which this mount had there with its commit before. The mount has written
// over that version itself since (now), as it would have without a conflict: a
// program that keeps the database open then leaves one copy, not one for each
// commit.
//
// That is so only when it wrote in the same files. A sync that puts head's
// version there never writes in them: what a program then writes comes after
// head's version, and was is in the copy alone. A copy that anyone has changed
// is another version, and one with another name since is a user's file.
//
// Only a version with a -wal or -journal: a copy of a file alone can stand for
// the version of another mount that wrote the same bytes (place).
func (c *conflictCopies) dropOwn(ctx context.Context, p string, was, now sqliteSide) error {
	sameFile := func(i int) bool {
		return was[i] != nil && now[i] != nil && was[i].Ino == now[i].Ino && was[i].Igen == now[i].Igen
	}
	// What the commit before wrote can be the -wal (or -journal) alone, and
	// head's version can have come in that file alone.
	own := slices.IndexFunc(was[:3], func(e *Entry) bool { return e != nil && e.Vid == c.o.BaseVid })
	if !c.o.BaseOwn || was[1] == nil && was[2] == nil || own < 0 || !sameFile(own) || !sameFile(0) {
		return nil
	}
	if other, err := c.wroteAnother(ctx, p); err != nil || other {
		return err
	}
	// Copies go, so a name with nothing there is not the last.
	for n, gap := 1, 0; gap < 8; n++ {
		names := SQLiteMembers(copyName(p, n, was[:3]))
		switch there, err := lookupSide(ctx, c.h, names); {
		case err != nil:
			return err
		case there.empty():
			gap++
		case !there.same(was):
			gap = 0
		default:
			// A file that was emptied or cut in place is the same file, and the
			// copy is then all there is of the rows.
			if c.o.SQLiteOpens != nil {
				if opens, err := c.o.SQLiteOpens(ctx, SQLiteEntries{c.rel(p), now[0], now[1], now[2]}); err != nil || !opens {
					return err
				}
			}
			for i, e := range there[:3] {
				if e != nil {
					c.h.remove(names[i])
					c.plan.Actions = append(c.plan.Actions, Action{Kind: ActRemove, Path: names[i]})
				}
			}
			return nil
		}
	}
	return nil
}

// wroteAnother reports whether the job's base commit wrote another database (or
// file) whose copies are named like those of p: a copy of that commit can then
// be of either.
func (c *conflictCopies) wroteAnother(ctx context.Context, p string) (bool, error) {
	const most, longest = 1000, 180
	stem, ext := conflictBase(BaseOf(p))
	if len(stem) > longest {
		return true, nil // the names of copies are cut to fit
	}
	dir := ParentOf(c.rel(p))
	from := Join(dir, stem+" (conflict ")
	others, err := c.b.Children(ctx, dir, from, most)
	if err != nil {
		return false, err
	}
	if len(others) == most && strings.HasPrefix(others[most-1].Path, from) {
		return true, nil // too many to say
	}
	others = slices.DeleteFunc(others, func(e Entry) bool { return !strings.HasPrefix(e.Path, from) })
	first, err := lookupSide(ctx, c.b, SQLiteMembers(Join(dir, stem+ext)))
	if err != nil {
		return false, err
	}
	for _, e := range first {
		if e != nil {
			others = append(others, *e)
		}
	}
	own := SQLiteMembers(c.rel(p))
	return slices.ContainsFunc(others, func(e Entry) bool {
		return e.Vid == c.o.BaseVid && !slices.Contains(own[:], e.Path)
	}), nil
}

// whole is head's version cur of p, with the -wal and -journal when it is a
// database that has one.
func (c *conflictCopies) whole(ctx context.Context, p string, cur *Entry) ([]*Entry, error) {
	version := []*Entry{cur, nil, nil}
	for i, suffix := range sqliteSidecars[:2] {
		if part, _, err := c.h.Lookup(ctx, p+suffix); err != nil {
			return nil, err
		} else if log, err := c.o.isLog(ctx, FileRef{E: part}); err != nil {
			return nil, err
		} else if log && cur.Type == TypeFile {
			version[i+1] = part
		}
	}
	if version[1] == nil && version[2] == nil {
		version = version[:1]
	}
	return version, nil
}

// aside moves head's version of p to its conflict copy, or only removes it
// when it is one already.
func (c *conflictCopies) aside(ctx context.Context, p string, version ...*Entry) error {
	cp, kept, err := c.place(ctx, p, false, version...)
	if err != nil {
		return err
	}
	if !kept {
		c.plan.over(cp, ReasonConflictCopy)
	}
	for i, e := range version {
		if e == nil {
			continue
		}
		src, moved := SQLiteMembers(p)[i], *e
		c.h.remove(src)
		if kept {
			c.plan.Actions = append(c.plan.Actions, Action{Kind: ActRemove, Path: src})
			continue
		}
		moved.Path = SQLiteMembers(cp)[i]
		c.h.put(&moved)
		c.plan.Actions = append(c.plan.Actions, Action{Kind: ActMove, Path: src, Dst: moved.Path, Entry: &moved})
	}
	return nil
}

// beside puts the job's version of p to its conflict copy, unless it is one
// already.
func (c *conflictCopies) beside(ctx context.Context, p string, me *Entry) error {
	cp, kept, err := c.place(ctx, p, true, me)
	if err != nil || kept {
		return err
	}
	me.Path = cp
	c.plan.over(cp, ReasonConflictCopy)
	c.h.put(me)
	c.plan.Actions = append(c.plan.Actions, Action{Kind: ActPut, Path: cp, Entry: me})
	return nil
}

// sameBytes reports whether two file versions hold the same bytes, when
// opts can tell: regular files of one size.
func sameBytes(ctx context.Context, o PlanOpts, a, b FileRef) (bool, error) {
	if o.SameBytes == nil || a.E.Type != TypeFile || b.E.Type != TypeFile || a.E.Size != b.E.Size {
		return false, nil
	}
	return o.SameBytes(ctx, a, b)
}

// conflictTag is the time a version's copy is dated by: its commit's, from
// the vid, so a rerun names the copy the same.
func conflictTag(vid [16]byte) string {
	ms := int64(vid[0])<<40 | int64(vid[1])<<32 | int64(vid[2])<<24 | int64(vid[3])<<16 | int64(vid[4])<<8 | int64(vid[5])
	return time.UnixMilli(ms).UTC().Format("2006-01-02 1504")
}

func maxLen(ss []string) (n int) {
	for _, s := range ss {
		n = max(n, len(s))
	}
	return n
}

// sqliteSide is one side's version of a database: the entries of the
// database, its -wal, -journal and -shm (nil: absent).
type sqliteSide [4]*Entry

func lookupSide(ctx context.Context, t Tree, paths [4]string) (s sqliteSide, err error) {
	for i, p := range paths {
		e, ok, err := t.Lookup(ctx, p)
		if err != nil {
			return s, err
		}
		if ok {
			s[i] = e
		}
	}
	return s, nil
}

func sameVersion(a, b *Entry) bool {
	if a == nil || b == nil {
		return a == b
	}
	return a.Type == b.Type && a.Vid == b.Vid
}

// same compares the database, -wal and -journal; -shm is never content.
func (s sqliteSide) same(o sqliteSide) bool {
	for i := 0; i < 3; i++ {
		if !sameVersion(s[i], o[i]) {
			return false
		}
	}
	return true
}

func (s sqliteSide) empty() bool { return s[0] == nil && s[1] == nil && s[2] == nil }

// writeTime is the side's newest write (see writeTime); with bounded, the
// job's own entries are bounded below by their commit's base (writeLo).
func (s sqliteSide) writeTime(o *PlanOpts, bounded bool) (t int64) {
	for i := 0; i < 3; i++ {
		if e := s[i]; e != nil {
			l := int64(0)
			if bounded && o.isSide(e.Vid) {
				l = o.writeLo(e.Vid)
			}
			t = max(t, writeTime(e, l))
		}
	}
	return t
}

// sqliteFamilies finds the SQLite databases a job touches, by their path
// (relative): one with a changed sidecar, or a changed file with a -wal or
// -journal beside it in M or in head. A family needs the database file on
// some side, and every member present on any side a regular file; anything
// else stays per file (a lone "notes-journal" is just a file). In drive mode
// head or the base may have a folder or a link at the database's name: a
// database that the job wrote to is then kept beside head's, and whole.
func sqliteFamilies(ctx context.Context, h *HeadView, b, m Tree, cs []Change, pre func(string) string, o *PlanOpts) (map[string]bool, error) {
	cand := map[string]bool{} // whether the job wrote to it
	for _, c := range cs {
		if db, ok := SQLiteSidecar(c.Path); ok {
			cand[db] = cand[db] || c.M != nil && !IsSQLiteShm(c.Path)
			continue
		}
		e := c.M
		if e == nil {
			e = c.B
		}
		if e == nil || e.Type != TypeFile {
			continue
		}
		if _, ok := cand[c.Path]; ok {
			cand[c.Path] = cand[c.Path] || c.M != nil
			continue
		}
		for _, s := range sqliteSidecars[:2] {
			_, inM, err := m.Lookup(ctx, c.Path+s)
			if err != nil {
				return nil, err
			}
			_, inH, err := h.Lookup(ctx, pre(c.Path+s))
			if err != nil {
				return nil, err
			}
			if inM || inH {
				cand[c.Path] = c.M != nil
				break
			}
		}
	}
	out := map[string]bool{}
next:
	for k, wrote := range cand {
		if k == "" || !ValidIndexPath(k) {
			continue
		}
		rel := SQLiteMembers(k)
		abs := rel
		for i := range abs {
			abs[i] = pre(abs[i])
		}
		hasDB, replaced := false, false
		for n, side := range []struct {
			t     Tree
			paths [4]string
		}{{b, rel}, {m, rel}, {h, abs}} {
			s, err := lookupSide(ctx, side.t, side.paths)
			if err != nil {
				return nil, err
			}
			for i, e := range s {
				if e == nil || e.Type == TypeFile {
					continue
				}
				if replaced = i == 0 && n != 1 && o.KeepBoth && wrote; !replaced {
					continue next
				}
			}
			hasDB = hasDB || s[0] != nil && s[0].Type == TypeFile
		}
		if replaced {
			// Where the job has no log of it, the database file is all of it,
			// and what has the name of a log is another file.
			var other, log bool
			for i := 1; i < 3; i++ {
				mine, _, err := m.Lookup(ctx, rel[i])
				if err != nil {
					return nil, err
				}
				heads, _, err := h.Lookup(ctx, abs[i])
				if err != nil {
					return nil, err
				}
				for _, f := range []FileRef{{E: mine, Side: true}, {E: heads}} {
					is, err := o.isLog(ctx, f)
					if err != nil {
						return nil, err
					}
					other, log = other || f.E != nil && !is, log || is && f.Side
				}
			}
			if other && !log {
				continue next
			}
		}
		if hasDB {
			out[k] = true
		}
	}
	return out, nil
}

// planSQLite decides one SQLite database k (relative) as a unit: every
// member comes from the job or every member stays head's, never a mix. It
// emits the removals and moves, and returns the entries to write once the
// other writes are done.
//
//   - A change to -shm alone (a reader opened the database) is no write.
//   - A job whose members are copies of head's versions (a drive sync wrote
//     them), deletions and empty sidecars only, or whose version is a
//     checkpoint or rollback of the one it was given (o.SameSQLite), made no
//     transaction: dropped.
//   - Deleting the database loses to a newer remote change (R8).
//   - Otherwise, when head changed it since the job's base (its committed
//     content, o.SameSQLiteHead, not only its files), the later
//     commit wins in git mode, and the newer write wins in drive mode, the
//     older version kept beside it whole as one conflict copy
//     ("x (conflict …).db" with its "-wal" and "-journal"; never "-shm").
func planSQLite(ctx context.Context, h *HeadView, b, m Tree, plan *Plan, k string, pre func(string) string, copies *conflictCopies, o PlanOpts) ([]*Entry, error) {
	rel := SQLiteMembers(k)
	var abs [4]string
	for i := range rel {
		abs[i] = pre(rel[i])
	}
	bs, err := lookupSide(ctx, b, rel)
	if err != nil {
		return nil, err
	}
	ms, err := lookupSide(ctx, m, rel)
	if err != nil {
		return nil, err
	}
	hs, err := lookupSide(ctx, h, abs)
	if err != nil {
		return nil, err
	}
	if bs.same(ms) || ms.same(hs) {
		return nil, nil // only -shm changed, or head holds this version already
	}
	own := false
	for i := 0; i < 3; i++ {
		// An empty -wal or -journal is no write: a reader's connection
		// creates the -wal empty, and a writer that empties one has
		// written the database itself.
		if e := ms[i]; e != nil && !sameVersion(bs[i], e) && o.own(e.Vid) && (i == 0 || e.Size > 0) {
			own = true
		}
	}
	deleted := ms.empty() && !bs.empty()
	if !own && !deleted {
		return nil, nil
	}
	if own && o.SameSQLite != nil {
		same, err := o.SameSQLite(ctx, SQLiteEntries{k, bs[0], bs[1], bs[2]}, SQLiteEntries{k, ms[0], ms[1], ms[2]})
		if err != nil {
			return nil, err
		}
		if same {
			return nil, nil
		}
	}
	remote := !bs.same(hs)
	if remote && !bs.empty() && !hs.empty() && o.SameSQLiteHead != nil {
		// A writer's commit can catch a transaction in flight: the database
		// with its hot journal. That job made no transaction and was dropped
		// (SameSQLite), so head keeps the database without the journal, and
		// the writer's next job, based on the commit that has it, found head
		// "changed" and put its own previous version aside as a conflict
		// copy. Only a change to the committed content is another writer's.
		same, err := o.SameSQLiteHead(ctx, SQLiteEntries{k, bs[0], bs[1], bs[2]}, SQLiteEntries{abs[0], hs[0], hs[1], hs[2]})
		if err != nil {
			return nil, err
		}
		remote = !same
	}
	if deleted {
		if remote && !hs.empty() {
			plan.skip(abs[0], ReasonDeleteLost) // R8
			return nil, nil
		}
		for i, e := range hs {
			if e != nil {
				h.remove(abs[i]) // R7
				plan.Actions = append(plan.Actions, Action{Kind: ActRemove, Path: abs[i]})
			}
		}
		return nil, nil
	}
	if remote && !hs.empty() && o.KeepBoth {
		if err := copies.dropOwn(ctx, abs[0], bs, ms); err != nil {
			return nil, err
		}
	}
	for i := 1; i < 3 && hs[0] != nil && hs[0].Type != TypeFile; i++ {
		// No part of head's folder or link. What the job wrote over or removed goes.
		if e := hs[i]; e != nil && sameVersion(e, bs[i]) && !sameVersion(e, ms[i]) {
			h.remove(abs[i])
			plan.Actions = append(plan.Actions, Action{Kind: ActRemove, Path: abs[i]})
			hs[i] = nil
		}
	}
	folder := hs[0] != nil && hs[0].Type == TypeDir
	if o.KeepBoth && (folder || remote && !hs.empty() && ms.writeTime(&o, true) < hs.writeTime(&o, false)) {
		// Head's is the newer write, or a folder: the job's version is the
		// conflict copy.
		cp, kept, err := copies.place(ctx, abs[0], true, ms[:3]...)
		if err != nil || kept {
			return nil, err
		}
		plan.over(cp, ReasonConflictCopy)
		var puts []*Entry
		for i := 0; i < 3; i++ {
			if ms[i] != nil {
				e := *ms[i]
				e.Path = cp + strings.TrimPrefix(rel[i], k)
				puts = append(puts, &e)
			}
		}
		return puts, nil
	}
	switch {
	case remote && hs.empty():
		plan.over(abs[0], ReasonResurrected) // R1
	case remote && o.KeepBoth:
		// The job's is the newer write: head's version moves aside whole.
		if err := copies.aside(ctx, abs[0], hs[:3]...); err != nil {
			return nil, err
		}
		hs[0], hs[1], hs[2] = nil, nil, nil
	case remote:
		plan.over(abs[0], ReasonNewerRemoteReplaced) // git mode: the later commit wins
	}
	var puts []*Entry
	for i := range ms {
		switch {
		case ms[i] == nil && hs[i] != nil:
			h.remove(abs[i])
			plan.Actions = append(plan.Actions, Action{Kind: ActRemove, Path: abs[i]})
		case ms[i] != nil && !sameVersion(hs[i], ms[i]):
			e := *ms[i]
			e.Path = abs[i]
			puts = append(puts, &e)
		}
	}
	return puts, nil
}

// sameCopy reports whether m, a side's directory or symlink, is exactly g,
// head's entry the sync copied in: a directory with the same mode and owner
// (its times move with every child), a symlink with the same target.
func sameCopy(g, m *Entry) bool {
	if g.Type != m.Type {
		return false
	}
	switch m.Type {
	case TypeDir:
		return g.Mode == m.Mode && g.UID == m.UID && g.GID == m.GID
	case TypeSymlink:
		return g.Target == m.Target
	}
	return false
}
