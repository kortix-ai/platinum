package volgw

import (
	"context"
	"encoding/json"
	"errors"
	"sort"
	"sync"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A drive mount's commits each become a merge job, and a busy mount has
// several of them queued: each one's base is the one before it. Merged one
// by one, a batch applies the mount's hot paths again for every commit, so
// a batch costs per commit. Folded, a chain of one mount's consecutive jobs
// is applied once, as the change from the first job's base to the last
// job's side commit, and a batch costs per mount.
//
// A fold moves the chain's later jobs up to the first one's place in the
// FIFO. It only moves them past another mount's job whose paths are apart
// from theirs (no path of one is, or is under, a path of the other), so the
// result is what merging them one by one gives; otherwise the chain stops
// there and the rest merge on their own.

// mergeUnit is one apply of a batch: a job, or a folded chain of jobs.
type mergeUnit struct {
	jobs []int // batch indexes, oldest first
	job  MergeJob
	sub  string
	in   jobInput
}

// foldPath is one path a chain changed.
type foldPath struct {
	// eff is the version of the path the mount last saw that head may
	// hold: the first job's base's, or a copy a later sync gave it. The
	// chain's own versions in between are never in head (they are not
	// applied one by one), so the folded change is planned against eff.
	eff    *volimg.Entry
	effImg imageAt
	// m is the last change's version (nil: deleted), last that job's
	// position in the chain.
	m    *volimg.Entry
	last int
}

// foldInput is a chain being folded.
type foldInput struct {
	vids      [][16]byte
	paths     map[string]*foldPath
	removed   []volimg.RemovedCopy
	removedBy map[string]int
	foreign   map[string]bool // the jobs' jobInput.foreign
	dbs       map[string]bool // databaseOf every path above
	b1        *volimg.Index
	b1Img     imageAt
	// imgOf is where an eff entry's content lives (its job's base image).
	imgOf map[*volimg.Entry]imageAt
}

func newFold(in jobInput) *foldInput {
	return &foldInput{paths: map[string]*foldPath{}, removedBy: map[string]int{}, foreign: map[string]bool{}, dbs: map[string]bool{}, imgOf: map[*volimg.Entry]imageAt{},
		b1: in.b, b1Img: in.bImg}
}

func (f *foldInput) own(v [16]byte) bool {
	for _, x := range f.vids {
		if x == v {
			return true
		}
	}
	return false
}

// fits reports whether a job's changes compose with the chain's so far into
// the change merging them one by one would make. A path whose type changes
// across the chain's jobs, a removed copy (PlanOpts.Removed) or a removal that
// is not the mount's own on a path (or of a database) another of the chain's
// jobs changed, and a change that would part a database from its log
// (keepsDatabases) do not.
func (f *foldInput) fits(ctx context.Context, job MergeJob, in jobInput) bool {
	for p := range in.foreign {
		if f.dbs[databaseOf(p)] {
			return false
		}
	}
	for _, c := range in.changes {
		if _, ok := f.removedBy[c.Path]; ok || f.foreignOf(c.Path) {
			return false
		}
		p := f.paths[c.Path]
		if p == nil {
			continue
		}
		t := -1
		for _, e := range []*volimg.Entry{p.eff, p.m, c.B, c.M} {
			if e == nil {
				continue
			}
			if t < 0 {
				t = int(e.Type)
			} else if int(e.Type) != t {
				return false
			}
		}
	}
	for _, r := range removedCopies(job.Removed) {
		if f.dbs[databaseOf(r.Path)] {
			return false
		}
	}
	ok, err := f.keepsDatabases(ctx, job, in)
	return ok && err == nil // merged on its own, the job meets the error again and reports it
}

// keepsDatabases reports whether the job's changes to a SQLite database the
// chain changed before still give, folded, what the chain gives one by one.
//
// The plan takes a database whole, from the job that wrote it, and drops a
// job that wrote none of it (planSQLite). A job that removes x.db and leaves
// x.db-wal is such a job: on its own it changes nothing. Folded behind a job
// that wrote x.db-wal, the chain counts as the writer, and the log would go
// to head alone. So when two jobs of a chain change one database, the later
// one must have written it too, or have removed all of it. One removal of a
// part folds as well: that of the -journal, which is how SQLite commits what
// an earlier job of the chain wrote into the database.
func (f *foldInput) keepsDatabases(ctx context.Context, job MergeJob, in jobInput) (ok bool, err error) {
	defer volimg.Catch(&err)
	side := volimg.VidOf(job.Side.CommitID)
	type change struct{ log, wrote, copied, notJournal bool }
	dbs := map[string]*change{}
	for _, c := range in.changes {
		db := databaseOf(c.Path)
		log := db != c.Path
		if !f.dbs[db] || volimg.IsSQLiteShm(c.Path) || log && noLog(c.B) && noLog(c.M) {
			continue
		}
		d := dbs[db]
		if d == nil {
			d = &change{}
			dbs[db] = d
		}
		d.log = d.log || log
		d.notJournal = d.notJournal || c.Path != volimg.SQLiteMembers(db)[2]
		if c.M != nil {
			own := c.M.Vid == side
			d.copied = d.copied || !own
			d.wrote = d.wrote || own && c.M.Type == volimg.TypeFile && !(log && noLog(c.M))
		}
	}
	for db, d := range dbs {
		mem := volimg.SQLiteMembers(db)
		var left [3]bool // the database, its -wal and its -journal after this job
		for i := range left {
			if _, ok := f.removedBy[mem[i]]; ok {
				return false, nil
			}
			if _, left[i], err = in.m.Lookup(ctx, mem[i]); err != nil {
				return false, err
			}
			d.log = d.log || i > 0 && (left[i] || f.paths[mem[i]] != nil)
		}
		whole := d.wrote || left == [3]bool{} || left[0] && !d.notJournal
		if d.log && (d.copied || !whole) {
			return false, nil
		}
	}
	return true, nil
}

// databaseOf is the database p is a file of, going by its name: p itself,
// unless it is named like a log of one.
func databaseOf(p string) string {
	if db, ok := volimg.SQLiteSidecar(p); ok {
		return db
	}
	return p
}

// foreignOf reports whether p, or a file of its database, is a removal in the
// chain that is not the mount's own.
func (f *foldInput) foreignOf(p string) bool {
	for _, m := range volimg.SQLiteMembers(databaseOf(p)) {
		if f.foreign[m] {
			return true
		}
	}
	return false
}

// noLog: a -wal or -journal that is not there, or is empty, holds nothing.
func noLog(e *volimg.Entry) bool { return e == nil || e.Type == volimg.TypeFile && e.Size == 0 }

func (f *foldInput) add(job MergeJob, in jobInput) {
	pos := len(f.vids)
	f.vids = append(f.vids, volimg.VidOf(job.Side.CommitID))
	for _, c := range in.changes {
		p := f.paths[c.Path]
		switch {
		case p == nil:
			p = &foldPath{eff: c.B, effImg: in.bImg}
			f.paths[c.Path] = p
		case c.B != nil && !f.own(c.B.Vid):
			// A copy the mount's sync gave it since: head held it then.
			p.eff, p.effImg = c.B, in.bImg
		}
		if p.eff != nil {
			f.imgOf[p.eff] = p.effImg
		}
		p.m, p.last = c.M, pos
		f.dbs[databaseOf(c.Path)] = true
	}
	for _, r := range removedCopies(job.Removed) {
		f.removed = append(f.removed, r)
		f.removedBy[r.Path] = pos
		f.dbs[databaseOf(r.Path)] = true
	}
	for p := range in.foreign {
		f.foreign[p], f.dbs[databaseOf(p)] = true, true
	}
}

// errNotChain: the jobs' commits do not chain (a base is not the commit
// before it), so they merge one by one.
var errNotChain = errors.New("volgw: jobs do not chain")

// changes is the folded Δ: Diff(first base, last side), every path planned
// against what head may hold (eff), plus the deletes of copies the chain
// took in and removed again (neither end holds them).
func (f *foldInput) changes(ctx context.Context, mn *volimg.Index) ([]volimg.Change, error) {
	if err := volimg.PrefetchDiff(ctx, f.b1, mn); err != nil {
		return nil, err
	}
	d, err := volimg.Diff(ctx, f.b1, mn)
	if err != nil {
		return nil, err
	}
	out := d[:0]
	seen := make(map[string]bool, len(d))
	for _, c := range d {
		p := f.paths[c.Path]
		if p == nil && f.foreign[c.Path] {
			continue
		}
		if p == nil {
			return nil, errNotChain
		}
		seen[c.Path] = true
		c.B, c.Del = p.eff, c.M == nil
		if c.B == nil && c.M == nil {
			continue
		}
		out = append(out, c)
	}
	var extra []volimg.Change
	for path, p := range f.paths {
		if !seen[path] && p.m == nil && p.eff != nil {
			extra = append(extra, volimg.Change{Path: path, Del: true, B: p.eff})
		}
	}
	sort.Slice(extra, func(i, j int) bool { return extra[i].Path < extra[j].Path })
	return append(out, extra...), nil
}

// foldBase is B for a folded job: eff for every path the chain changed, the
// first job's base for the rest. The planner only looks paths up.
type foldBase struct{ f *foldInput }

func (t foldBase) Lookup(ctx context.Context, p string) (*volimg.Entry, bool, error) {
	if fp, ok := t.f.paths[p]; ok {
		return fp.eff, fp.eff != nil, nil
	}
	return t.f.b1.Lookup(ctx, p)
}

func (t foldBase) Children(ctx context.Context, dir, after string, limit int) ([]volimg.Entry, error) {
	return t.f.b1.Children(ctx, dir, after, limit)
}

// imageOf is where a B entry's content lives.
func (in *jobInput) imageOf(e *volimg.Entry) imageAt {
	if in.fold != nil {
		if at, ok := in.fold.imgOf[e]; ok {
			return at
		}
	}
	return in.bImg
}

// footprint is the set of head paths a job's apply can act on: every change
// but a copy's (never applied) and a directory's whose times alone moved,
// and its removed copies. A SQLite sidecar counts as its database.
func footprint(job MergeJob, sub string, in jobInput) map[string]bool {
	own := map[[16]byte]bool{volimg.VidOf(job.Side.CommitID): true}
	for _, v := range ownVids(job) {
		own[v] = true
	}
	out := make(map[string]bool, len(in.changes))
	add := func(p string) {
		out[databaseOf(volimg.Join(sub, p))] = true
	}
	for _, c := range in.changes {
		if c.M != nil && !own[c.M.Vid] {
			continue
		}
		if c.B != nil && c.M != nil && c.B.Type == volimg.TypeDir && c.M.Type == volimg.TypeDir &&
			c.B.Mode == c.M.Mode && c.B.UID == c.M.UID && c.B.GID == c.M.GID {
			continue
		}
		add(c.Path)
	}
	for _, r := range removedCopies(job.Removed) {
		add(r.Path)
	}
	return out
}

// overlaps reports whether a path of one set is, or is under, a path of the
// other.
func overlaps(a, b map[string]bool) bool {
	in := func(x, set map[string]bool) bool {
		for p := range x {
			for q := p; ; q = volimg.ParentOf(q) {
				if set[q] {
					return true
				}
				if q == "" {
					break
				}
			}
		}
		return false
	}
	return in(a, b) || in(b, a)
}

// mountOf is the mount a job's side commit came from, when the CP says.
func mountOf(j MergeJob) string {
	var a struct {
		MountID string `json:"mountId"`
	}
	_ = json.Unmarshal(j.Author, &a)
	return a.MountID
}

// chained reports whether job j's commit is the next commit of job c's
// mount: drive mode, the same subtree, and j's base is c's side commit.
func chained(jobs []MergeJob, subs []string, ins []jobInput, c, j int) bool {
	a, b := jobs[c], jobs[j]
	if !a.KeepBoth || !b.KeepBoth || ins[j].err != nil || subs[c] != subs[j] {
		return false
	}
	if len(a.OwnCommits) > 0 || len(b.OwnCommits) > 0 {
		return false // a resubmission merges alone: its versions are not its vid's
	}
	if b.Base.CommitID == "" || b.Base.CommitID != a.Side.CommitID || b.Base.SubPath != "" || (b.BaseSide != nil && !*b.BaseSide) {
		return false
	}
	ma, mb := mountOf(a), mountOf(b)
	return ma == "" || mb == "" || ma == mb
}

// foldJobs groups a batch into its applies, in the order they run: each
// job alone, or a chain of one mount's jobs folded at its first job's place.
func (g *Gateway) foldJobs(ctx context.Context, jobs []MergeJob, subs []string, ins []jobInput) []mergeUnit {
	n := len(jobs)
	owner := make([]int, n) // the batch index of the unit a job runs in; -1 unassigned
	for i := range owner {
		owner[i] = -1
	}
	prints := make([]map[string]bool, n)
	print := func(i int) map[string]bool {
		if prints[i] == nil {
			prints[i] = footprint(jobs[i], subs[i], ins[i])
		}
		return prints[i]
	}
	chains := map[int][]int{}
	folds := map[int]*foldInput{}
	for i := 0; i < n; i++ {
		if owner[i] >= 0 {
			continue
		}
		owner[i] = i
		if !jobs[i].KeepBoth || ins[i].err != nil {
			continue
		}
		chain := []int{i}
		var f *foldInput
		for j := i + 1; j < n; j++ {
			if owner[j] >= 0 || !chained(jobs, subs, ins, chain[len(chain)-1], j) {
				continue
			}
			if f == nil {
				f = newFold(ins[i])
				f.add(jobs[i], ins[i])
			}
			ok := f.fits(ctx, jobs[j], ins[j])
			// j moves up past every job between that runs after i.
			for x := i + 1; ok && x < j; x++ {
				if owner[x] < 0 && overlaps(print(j), print(x)) {
					ok = false
				}
			}
			if !ok {
				break // only j could continue the chain
			}
			f.add(jobs[j], ins[j])
			chain = append(chain, j)
			owner[j] = i
		}
		if len(chain) > 1 {
			chains[i], folds[i] = chain, f
		}
	}

	// The folded Δ of each chain, all at once.
	built := map[int]jobInput{}
	var mu sync.Mutex
	var wg sync.WaitGroup
	for i, chain := range chains {
		wg.Add(1)
		go func() {
			defer wg.Done()
			f, last := folds[i], ins[chain[len(chain)-1]]
			var err error
			var cs []volimg.Change
			func() {
				defer volimg.Catch(&err)
				cs, err = f.changes(ctx, last.m)
			}()
			if err != nil {
				g.cfg.Logf("[volgw] merge: folding %d jobs from %s failed, merging them one by one: %v", len(chain), jobs[i].JobID, err)
				return
			}
			in := jobInput{b: f.b1, bImg: f.b1Img, m: last.m, sideMap: last.sideMap, side: last.side, guard: last.guard, changes: cs, foreign: f.foreign, fold: f}
			in.sideReads = sideReads(in)
			mu.Lock()
			built[i] = in
			mu.Unlock()
		}()
	}
	wg.Wait()

	var units []mergeUnit
	for i := 0; i < n; i++ {
		if in, ok := built[i]; ok {
			chain := chains[i]
			job := jobs[chain[len(chain)-1]]
			job.JobID, job.Base, job.BaseSide, job.Removed = jobs[i].JobID, jobs[i].Base, jobs[i].BaseSide, nil
			units = append(units, mergeUnit{jobs: chain, job: job, sub: subs[i], in: in})
			for _, j := range chain {
				ins[j] = jobInput{}
			}
			continue
		}
		if o := owner[i]; o != i {
			if _, ok := built[o]; ok {
				continue // runs folded at o
			}
		}
		units = append(units, mergeUnit{jobs: []int{i}, job: jobs[i], sub: subs[i], in: ins[i]})
	}
	return units
}

// split hands a folded apply's result to its jobs: each report goes to the
// job whose change it came from (the last one when none), the steps taken
// to the first.
func (u *mergeUnit) split(res *JobResult, jobs []MergeJob) []JobResult {
	f := u.in.fold
	out := make([]JobResult, len(u.jobs))
	for k, j := range u.jobs {
		out[k].JobID = jobs[j].JobID
	}
	out[0].actions = res.actions
	who := func(key string) int {
		if p := f.paths[key]; p != nil {
			return p.last
		}
		if k, ok := f.removedBy[key]; ok {
			return k
		}
		return len(out) - 1
	}
	for i, key := range res.overKeys {
		r := &out[who(key)]
		r.OverwrittenCount++
		if i < len(res.Overwritten) && len(r.Overwritten) < volimg.MaxReports {
			r.Overwritten = append(r.Overwritten, res.Overwritten[i])
		}
	}
	for i, key := range res.skipKeys {
		r := &out[who(key)]
		r.SkippedCount++
		if i < len(res.Skipped) && len(r.Skipped) < volimg.MaxReports {
			r.Skipped = append(r.Skipped, res.Skipped[i])
		}
	}
	for k := range out {
		out[k].Overwritten, out[k].Skipped = nonNil(out[k].Overwritten), nonNil(out[k].Skipped)
	}
	return out
}
