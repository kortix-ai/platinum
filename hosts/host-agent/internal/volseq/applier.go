package volseq

import (
	"context"
	"errors"
	"fmt"
	"path"
	"sort"
	"sync"
	"time"
)

// Record is one copy the applier puts in place (or takes away), as vold
// records it before the rename, so the replica's next commit never sends it
// back as its own (vold.AdoptEntry).
type Record struct {
	Path    string
	Vid     string
	Size    int64
	MtimeMs int64
	Ino     uint64
	Dir     bool
	Gone    bool
	Pending bool
	At      Stat // the object as placed
}

// Target is the host an applier writes through.
type Target interface {
	// Begin marks paths as touched and holds commits. It does not serialize
	// guest writes; the producer fences reported changes at placement.
	Begin(ctx context.Context, paths []string) (end func(), err error)
	// Adopt records copies with vold, before they are renamed into place.
	Adopt(ctx context.Context, recs []Record) error
	// Placed reports recorded copies in place, and what the stream put or
	// removed (the replica's syncs and change-log runs see them as theirs).
	Placed(ctx context.Context, recs []Record)
	// Base is what the replica holds at p when the table has no record of
	// it: a sync's or a change-log run's copy, or the mounted commit's
	// version, while st still matches it. known false: none of them.
	Base(p string, st Stat) (vid string, known bool)
	// Changed tells the guests served from the replica.
	Changed(paths []string)
}

// Cursors keeps each replica's applied cursor across restarts.
type Cursors interface {
	Load(replicaID string) (int64, bool)
	Save(replicaID string, seq int64)
}

// Reader reads the volume's log after a seq, for a gap: (entries, last
// seq covered, more).
type Reader func(ctx context.Context, after int64) ([]Entry, int64, bool, error)

// ApplierConfig sets an applier up.
type ApplierConfig struct {
	ReplicaID string
	// CursorKey is what its cursor is kept under (default ReplicaID). The
	// host keys it by the replica's epoch too: a replica reopened at a new
	// epoch is back at its commit, and starts its cursor afresh.
	CursorKey string
	FS        FS
	// Producer supplies this replica's observed-change fence and version table.
	Producer *Producer
	Target   Target
	Cursors  Cursors
	Read     Reader
	Logf     func(format string, args ...any)
}

// Applier applies the stream into one replica, in seq order.
type Applier struct {
	cfg      ApplierConfig
	versions *Versions
	mu       sync.Mutex // one push at a time
}

func NewApplier(cfg ApplierConfig) *Applier {
	if cfg.Logf == nil {
		cfg.Logf = func(string, ...any) {}
	}
	if cfg.CursorKey == "" {
		cfg.CursorKey = cfg.ReplicaID
	}
	return &Applier{cfg: cfg, versions: cfg.Producer.cfg.Versions}
}

// Cursor is the last seq this replica has applied (or decided to leave).
func (a *Applier) Cursor() int64 {
	c, _ := a.cfg.Cursors.Load(a.cfg.CursorKey)
	return c
}

// Push applies one push: the entries after req.Prev up to req.Last, in seq
// order. A push this replica is already past is a no-op; one that starts
// past its cursor first reads what it missed from the log.
func (a *Applier) Push(ctx context.Context, req PushReq) (resp PushResp, err error) {
	t0 := time.Now()
	a.mu.Lock()
	defer a.mu.Unlock()
	stages := &Stages{}
	stages.Add("lock", t0)
	ctx = context.WithValue(ctx, stagesKey{}, stages)
	defer func() { resp.StagesMs = stages.Ms() }()
	cur, ok := a.cfg.Cursors.Load(a.cfg.CursorKey)
	if !ok {
		// A replica the stream reaches for the first time: what came before
		// is the P2 path's (the log run and the sync), this is where the
		// stream starts.
		cur = req.Prev
	}
	if req.Prev > cur {
		resp.Gap = true
		next, err := a.catchUp(ctx, cur, req.Prev, &resp)
		if err != nil {
			resp.Cursor = next
			a.cfg.Cursors.Save(a.cfg.CursorKey, next)
			return resp, err
		}
		cur = next
	}
	var todo []Entry
	for _, e := range req.Entries {
		if e.Seq > cur {
			todo = append(todo, e)
		}
	}
	if err := a.apply(ctx, todo, &resp); err != nil {
		return resp, err
	}
	if req.Last > cur {
		cur = req.Last
	}
	for _, e := range todo {
		cur = max(cur, e.Seq)
	}
	tc := time.Now()
	a.cfg.Cursors.Save(a.cfg.CursorKey, cur)
	stages.Add("cursor", tc)
	resp.Cursor = cur
	return resp, nil
}

// catchUp applies the log after cur up to (at least) to.
func (a *Applier) catchUp(ctx context.Context, cur, to int64, resp *PushResp) (int64, error) {
	if a.cfg.Read == nil {
		return cur, errors.New("volseq: a gap in the stream and no log to read it from")
	}
	for cur < to {
		tr := time.Now()
		entries, last, more, err := a.cfg.Read(ctx, cur)
		StagesOf(ctx).Add("read", tr)
		if err != nil {
			return cur, fmt.Errorf("volseq: read the log after %d: %w", cur, err)
		}
		if err := a.apply(ctx, entries, resp); err != nil {
			return cur, err
		}
		if last <= cur && !more {
			break
		}
		cur = max(cur, last)
		if !more && cur < to {
			// The log has nothing past this yet (the push's rows were in a
			// transaction this read did not see): the push is what follows.
			break
		}
	}
	return max(cur, to), nil
}

// verdict is what one entry does here.
type verdict int

const (
	vKept    verdict = iota // this replica holds something else: the merge decides
	vThere                  // already here
	vApply                  // apply it
	vRelabel                // here under its stream version: record the commit's
)

// local is what the replica holds at a path: the object, and the version
// it is (known false: nothing this host can vouch for).
type local struct {
	st         Stat
	ver        Version
	known      bool
	generation uint64
}

func (a *Applier) localOf(p string) (local, error) {
	if a.cfg.Producer.hasPendingChange(p) {
		return local{}, nil
	}
	st, err := a.cfg.FS.Lstat(p)
	if err != nil {
		return local{}, err
	}
	v, generation := a.versions.watch(p)
	if !v.Unknown {
		switch {
		case v.Gone && !st.Exists:
			return local{st: st, ver: v, known: true, generation: generation}, nil
		case !v.Gone && st.Exists && (v.At.Same(st) || v.Dir && st.IsDir() && v.At.Ino == st.Ino):
			return local{st: st, ver: v, known: true, generation: generation}, nil
		}
	}
	vid, known := a.cfg.Target.Base(p, st)
	if !known {
		return local{st: st}, nil
	}
	if vid == "" {
		return local{st: st, ver: Version{Gone: true}, known: !st.Exists, generation: generation}, nil
	}
	return local{st: st, ver: Version{Vid: vid, Dir: st.IsDir(), At: st}, known: st.Exists, generation: generation}, nil
}

// judge decides one entry against what is here.
func judge(e *Entry, l local, parent Stat) verdict {
	if !l.known {
		return vKept
	}
	switch e.Op {
	case "put":
		if l.st.Exists && !l.st.IsReg() {
			return vKept
		}
		if l.ver.holds(e.Vid) {
			return vThere
		}
		if e.StreamVid != "" && l.ver.holds(e.StreamVid) {
			return vRelabel
		}
		if !l.ver.holds(e.BaseVid) || !parent.IsDir() {
			return vKept
		}
		return vApply
	case "mkdir":
		if l.st.IsDir() {
			return vThere
		}
		if l.st.Exists || !parent.IsDir() {
			return vKept
		}
		return vApply
	case "del":
		if !l.st.Exists {
			return vThere
		}
		if !l.st.IsReg() || !l.ver.holds(e.BaseVid) {
			return vKept
		}
		return vApply
	case "rmdir":
		if !l.st.Exists {
			return vThere
		}
		if !l.st.IsDir() || !l.ver.holds(e.BaseVid) {
			return vKept
		}
		return vApply
	}
	return vKept
}

// apply applies entries (seq order) that are the stream's to apply. A
// step's files are staged first, recorded with vold in one call, then
// renamed; a folder op, or a second change at a path, starts a new step.
func (a *Applier) apply(ctx context.Context, entries []Entry, resp *PushResp) error {
	var mine []Entry
	for _, e := range entries {
		if e.MountID == a.cfg.ReplicaID || !e.stream() {
			continue // its own, or one the P2 log run applies (it needs the writer's commit)
		}
		mine = append(mine, e)
	}
	if len(mine) == 0 {
		return nil
	}
	paths := map[string]bool{}
	for _, e := range mine {
		paths[e.Path] = true
		if d := path.Dir(e.Path); d != "." {
			paths[d] = true
		}
	}
	list := make([]string, 0, len(paths))
	for p := range paths {
		list = append(list, p)
	}
	sort.Strings(list)
	st := StagesOf(ctx)
	end, err := a.cfg.Target.Begin(ctx, list)
	if err != nil {
		return err
	}
	defer end()
	var changed []string
	for i := 0; i < len(mine); {
		j := i
		seen := map[string]bool{}
		for j < len(mine) && !seen[mine[j].Path] && (mine[j].Op == "put" || mine[j].Op == "del") {
			seen[mine[j].Path] = true
			j++
		}
		if j == i {
			j = i + 1 // a folder op, alone
		}
		c, err := a.step(ctx, mine[i:j], resp)
		changed = append(changed, c...)
		if err != nil {
			tn := time.Now()
			a.cfg.Target.Changed(changed)
			st.Add("notify", tn)
			return err
		}
		i = j
	}
	tn := time.Now()
	a.cfg.Target.Changed(changed)
	st.Add("notify", tn)
	return nil
}

func ms(ns int64) int64 { return ns / 1e6 }

// step applies entries at distinct paths (puts and dels), or one folder op.
func (a *Applier) step(ctx context.Context, entries []Entry, resp *PushResp) (changed []string, err error) {
	type planned struct {
		e    *Entry
		l    local
		tmp  string
		tmpS Stat
		rec  Record
	}
	var plan []*planned
	var recs []Record
	var relabels []Record
	var relabelGenerations []uint64
	now := time.Now()
	defer func() {
		for _, p := range plan {
			if p.tmp != "" {
				a.cfg.FS.RemoveTemp(p.tmp)
			}
		}
	}()
	for i := range entries {
		e := &entries[i]
		ts := time.Now()
		l, err := a.localOf(e.Path)
		if err != nil {
			resp.Kept++
			continue
		}
		var parent Stat
		if d := path.Dir(e.Path); d == "." {
			parent = Stat{Exists: true, Type: typeDir}
		} else if parent, err = a.cfg.FS.Lstat(d); err != nil {
			resp.Kept++
			continue
		}
		StagesOf(ctx).Add("stat", ts)
		switch judge(e, l, parent) {
		case vKept:
			resp.Kept++
			continue
		case vThere:
			resp.There++
			continue
		case vRelabel:
			r := Record{Path: e.Path, Vid: e.Vid, Size: l.st.Size, MtimeMs: ms(l.st.MtimeNs), Ino: l.st.Ino, At: l.st}
			relabels = append(relabels, r)
			relabelGenerations = append(relabelGenerations, l.generation)
			continue
		}
		p := &planned{e: e, l: l}
		switch e.Op {
		case "put":
			tw := time.Now()
			tmp, st, err := a.cfg.FS.WriteTemp(e.Path, e.Data, Meta{Mode: e.Mode, UID: e.UID, GID: e.GID, MtimeNs: e.MtimeNs})
			StagesOf(ctx).Add("write", tw)
			if err != nil {
				a.cfg.Logf("[volseq] %s: stage %s: %v", a.cfg.ReplicaID, e.Path, err)
				resp.Kept++
				continue
			}
			p.tmp, p.tmpS = tmp, st
			// The renamed copy is the temp file's inode, size and mtime.
			p.rec = Record{Path: e.Path, Vid: e.Vid, Size: st.Size, MtimeMs: ms(st.MtimeNs), Ino: st.Ino, At: st}
		case "del":
			p.rec = Record{Path: e.Path, Vid: e.BaseVid, Gone: true}
		case "mkdir":
			p.rec = Record{Path: e.Path, Vid: e.Vid, Dir: true, Pending: true}
		case "rmdir":
			p.rec = Record{Path: e.Path, Vid: e.BaseVid, Gone: true}
		}
		plan = append(plan, p)
		recs = append(recs, p.rec)
	}
	if len(relabels) > 0 {
		if err := a.cfg.Target.Adopt(ctx, relabels); err != nil {
			return changed, fmt.Errorf("volseq: record relabelled copies: %w", err)
		}
		placed := relabels[:0]
		for i, r := range relabels {
			ok, _ := a.cfg.Producer.applyUnchanged(r.Path, relabelGenerations[i], func() (bool, error) {
				old, _ := a.versions.Get(r.Path)
				a.versions.Set(r.Path, Version{Vid: r.Vid, Alias: old.base(), At: r.At})
				return true, nil
			})
			if !ok {
				resp.Kept++
				continue
			}
			resp.Applied++
			placed = append(placed, r)
		}
		if len(placed) > 0 {
			a.cfg.Target.Placed(ctx, placed)
		}
	}
	if len(plan) == 0 {
		return changed, nil
	}
	// Recorded before anything is renamed or removed: a commit in between
	// would otherwise send the copy (or the removal) back as this replica's.
	trec := time.Now()
	err = a.cfg.Target.Adopt(ctx, recs)
	StagesOf(ctx).Add("record", trec)
	if err != nil {
		return changed, fmt.Errorf("volseq: record copies: %w", err)
	}
	var placed []Record
	for _, p := range plan {
		e := p.e
		ok, err := a.cfg.Producer.applyUnchanged(e.Path, p.l.generation, func() (bool, error) {
			var ok bool
			var err error
			switch e.Op {
			case "put":
				tr := time.Now()
				ok, err = a.cfg.FS.RenameOver(p.tmp, e.Path, p.l.st)
				StagesOf(ctx).Add("rename", tr)
				p.tmp = ""
				if ok {
					a.versions.Set(e.Path, Version{Vid: e.Vid, At: p.tmpS})
				}
			case "del":
				ok, err = a.cfg.FS.Unlink(e.Path, p.l.st)
				if ok {
					a.versions.Set(e.Path, Version{Gone: true, Vid: e.BaseVid})
				}
			case "mkdir":
				var st Stat
				ok, st, err = a.cfg.FS.Mkdir(e.Path, Meta{Mode: e.Mode, UID: e.UID, GID: e.GID, MtimeNs: e.MtimeNs})
				if ok {
					p.rec.Pending, p.rec.Ino, p.rec.At = false, st.Ino, st
					a.versions.Set(e.Path, Version{Vid: e.Vid, Dir: true, At: st})
				}
			case "rmdir":
				ok, err = a.cfg.FS.Rmdir(e.Path, p.l.st)
				if ok {
					a.versions.Set(e.Path, Version{Gone: true, Vid: e.BaseVid, Dir: true})
				}
			}
			return ok, err
		})
		if err != nil {
			a.cfg.Logf("[volseq] %s: %s %s: %v", a.cfg.ReplicaID, e.Op, e.Path, err)
		}
		if !ok {
			resp.Kept++ // a guest changed it meanwhile: its version stays
			continue
		}
		resp.Applied++
		if e.At > 0 {
			resp.LagMs = max(resp.LagMs, now.UnixMilli()-e.At)
		}
		placed = append(placed, p.rec)
		changed = append(changed, e.Path)
	}
	// A folder is recorded again with its inode, which is what a commit
	// matches a folder record by (the first one only said one was coming).
	var dirs []Record
	for _, r := range placed {
		if r.Dir && !r.Gone {
			dirs = append(dirs, r)
		}
	}
	if len(dirs) > 0 {
		if err := a.cfg.Target.Adopt(ctx, dirs); err != nil {
			a.cfg.Logf("[volseq] %s: record %d folders: %v", a.cfg.ReplicaID, len(dirs), err)
		}
	}
	if len(placed) > 0 {
		tp := time.Now()
		a.cfg.Target.Placed(ctx, placed)
		StagesOf(ctx).Add("placed", tp)
	}
	return changed, nil
}
