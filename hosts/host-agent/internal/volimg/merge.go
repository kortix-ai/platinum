package volimg

import (
	"context"
	"fmt"
	"regexp"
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
	// beside it, at the reported path.
	ReasonConflictCopy = "conflict_copy"
	// ReasonConflictLimit: the path already has MaxConflictCopies conflict
	// copies beside it, so this job's older version was not kept (skipped).
	ReasonConflictLimit = "conflict_copy_limit"
)

// MaxConflictCopies bounds the conflict copies one path collects. A file
// several mounts keep rewriting (a shared log, a rename-over state file)
// conflicts on every merge; past this many copies the older version of a
// conflict is dropped instead of kept, as last-write-wins allows.
const MaxConflictCopies = 3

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
}

func (p *Plan) over(path, reason string) {
	p.OverwrittenCount++
	if len(p.Overwritten) < MaxReports {
		p.Overwritten = append(p.Overwritten, Report{Path: "/" + path, Reason: reason})
	}
}

func (p *Plan) skip(path, reason string) {
	p.SkippedCount++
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
	copies  map[string]int  // conflict copies made, by dir+"\x00"+original name
}

// NewHeadView wraps the head index.
func NewHeadView(base Tree) *HeadView {
	return &HeadView{base: base, puts: map[string]*Entry{}, removed: map[string]bool{}, copies: map[string]int{}}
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
	// KeepBoth (drive mode): a file both this job and another commit changed
	// since the job's base keeps the newer write at its path (see
	// writeTime), and the older version is kept beside it as one conflict
	// copy (at most MaxConflictCopies per path).
	KeepBoth bool
	// BaseVid is the vid of the commit the job was computed against: its
	// writes all happened after it (the lower bound of writeTime).
	BaseVid [16]byte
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
	var dels, writes []Change
	for _, c := range valid {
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

	for _, d := range dels {
		p := pre(d.Path)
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
			if cur.Type == d.B.Type && cur.Vid == d.B.Vid {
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
			h.remove(p) // R10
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

	rootMeta := func() (*Entry, error) {
		e, ok, err := m.Lookup(ctx, "")
		if err != nil || ok {
			return e, err
		}
		return &Entry{Type: TypeDir, Mode: 0o40755, Nlink: 2}, nil
	}

	// keepAside (drive mode) moves the head's non-dir at p to a conflict
	// copy instead of dropping it for this job's version. limited: when p
	// already has MaxConflictCopies copies, the version is dropped instead.
	keepAside := func(p string, cur *Entry, limited bool) error {
		cp, ok, err := conflictCopyPath(ctx, h, p, cur.Vid, nil, limited)
		if err != nil {
			return err
		}
		if !ok {
			h.remove(p)
			plan.Actions = append(plan.Actions, Action{Kind: ActRemove, Path: p})
			plan.over(p, ReasonNewerRemoteReplaced)
			return nil
		}
		moved := *cur
		moved.Path = cp
		h.remove(p)
		h.put(&moved)
		plan.Actions = append(plan.Actions, Action{Kind: ActMove, Path: p, Dst: cp, Entry: &moved})
		plan.over(cp, ReasonConflictCopy)
		return nil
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
			if err := keepAside(a, cur, false); err != nil {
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

	for _, w := range writes {
		p := pre(w.Path)
		if o.SideVid != ([16]byte{}) && w.M.Type != TypeDir && w.M.Vid != o.SideVid {
			continue // a copy of someone else's version, not this job's change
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
			cp, _, err := conflictCopyPath(ctx, h, p, me.Vid, nil, false)
			if err != nil {
				return nil, err
			}
			me.Path = cp
			plan.over(cp, ReasonConflictCopy)
			h.put(&me)
			plan.Actions = append(plan.Actions, Action{Kind: ActPut, Path: cp, Entry: &me})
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
			if err := keepAside(p, cur, false); err != nil {
				return nil, err
			}
		case me.Type == TypeDir && cur.Type != TypeDir:
			plan.over(p, ReasonTypeChange)
			h.remove(p)
			plan.Actions = append(plan.Actions, Action{Kind: ActRemove, Path: p})
		default:
			// Both non-dirs: R2 when someone changed (or created) it after my base.
			if w.B == nil || cur.Vid != w.B.Vid || cur.Type != w.B.Type {
				if o.KeepBoth {
					// Drive mode, last write wins: the newer version keeps
					// the path and the older one is kept beside it, once
					// and within MaxConflictCopies.
					if writeTime(&me, vidNs(o.BaseVid)) >= writeTime(cur, 0) {
						if err := keepAside(p, cur, true); err != nil {
							return nil, err
						}
						break
					}
					cp, ok, err := conflictCopyPath(ctx, h, p, me.Vid, nil, true)
					if err != nil {
						return nil, err
					}
					if !ok {
						plan.skip(p, ReasonConflictLimit)
						continue
					}
					me.Path = cp
					plan.over(cp, ReasonConflictCopy)
					h.put(&me)
					plan.Actions = append(plan.Actions, Action{Kind: ActPut, Path: cp, Entry: &me})
					continue
				}
				plan.over(p, ReasonNewerRemoteReplaced)
			}
		}
		h.put(&me)
		plan.Actions = append(plan.Actions, Action{Kind: ActPut, Path: p, Entry: &me})
	}
	return plan, nil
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

// countCopies counts the conflict copies of dir/stem+ext in the view: the
// head's (read from its sorted listing, so a directory of any size costs one
// page) and those this merge made.
func (h *HeadView) countCopies(ctx context.Context, dir, stem, ext string) (int, error) {
	n := h.copies[dir+"\x00"+stem+ext]
	if h.baseHidden(dir) {
		return n, nil
	}
	prefix := stem + " (conflict "
	kids, err := h.base.Children(ctx, dir, Join(dir, prefix), 64)
	if err != nil {
		return 0, err
	}
	for _, k := range kids {
		name := BaseOf(k.Path)
		if !strings.HasPrefix(name, prefix) {
			break
		}
		// "x (conflict …).db-wal" is a sidecar of a copy of x.db, not a copy.
		if k.Type != TypeDir && !h.removed[k.Path] && strings.HasSuffix(name, ")"+ext) {
			n++
		}
	}
	return n, nil
}

// conflictCopyPath names the copy of a conflicting file: "notes (conflict
// 2026-09-27 1412).md" next to the original, dated by the version's commit
// (so a rerun picks the same name), numbered when that name is taken, and
// never nested. With sidecars (a SQLite database's), the name plus each
// suffix must be free too. ok is false when limited and p already has
// MaxConflictCopies copies: the version is not to be kept.
func conflictCopyPath(ctx context.Context, h *HeadView, p string, vid [16]byte, sidecars []string, limited bool) (cp string, ok bool, err error) {
	dir := ParentOf(p)
	stem, ext := conflictBase(BaseOf(p))
	ms := int64(vid[0])<<40 | int64(vid[1])<<32 | int64(vid[2])<<24 | int64(vid[3])<<16 | int64(vid[4])<<8 | int64(vid[5])
	tag := time.UnixMilli(ms).UTC().Format("2006-01-02 1504")
	for n := 1; ; n++ {
		label := "conflict " + tag
		switch {
		case n > 1000:
			// Never loop: past a thousand, the version id alone is unique.
			label = "conflict " + VidString(vid)
		case n > 1:
			label += fmt.Sprintf(" %d", n)
		}
		suffix := " (" + label + ")" + ext
		// Shorten the stem, never the suffix: the suffix is what makes the
		// name unique.
		st := stem
		if over := len(st) + len(suffix) + maxLen(sidecars) - 255; over > 0 {
			st = st[:max(len(st)-over, 0)]
		}
		cp = Join(dir, st+suffix)
		e, found, err := h.Lookup(ctx, cp)
		if err != nil {
			return "", false, err
		}
		if found && e.Vid == vid {
			return cp, true, nil // this version is kept there already
		}
		free := !found
		for _, s := range sidecars {
			if !free {
				break
			}
			_, taken, err := h.Lookup(ctx, cp+s)
			if err != nil {
				return "", false, err
			}
			free = !taken
		}
		if free || n > 1000 {
			if limited {
				c, err := h.countCopies(ctx, dir, stem, ext)
				if err != nil {
					return "", false, err
				}
				if c >= MaxConflictCopies {
					return "", false, nil
				}
			}
			h.copies[dir+"\x00"+stem+ext]++
			return cp, true, nil
		}
	}
}

func maxLen(ss []string) (n int) {
	for _, s := range ss {
		n = max(n, len(s))
	}
	return n
}
