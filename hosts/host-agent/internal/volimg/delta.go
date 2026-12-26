package volimg

import (
	"cmp"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"sort"
	"sync"
	"syscall"
	"time"
)

// DeltaStats describes one index delta.
type DeltaStats struct {
	CandidateInodes int
	ChangedPaths    int
	DeletedPaths    int
	RescannedDirs   int
	// DirentBlocks counts the dirty blocks read as directory blocks to find
	// the directories whose entries changed.
	DirentBlocks int
	// FullRescan is set when the delta could not place every changed inode
	// and diffed a full walk of the image against the base instead.
	FullRescan bool
	// Why names what sent the delta to the full walk: "dirent_cap" (more
	// dirty blocks to read for directory entries than maxDirentScan) or
	// "unplaced:N" (a changed inode in use that no rescan put at a path).
	Why string
	// FullDiff is how long the full diff took, and FullImageReads the part
	// of it spent reading the image's directories and inodes; the rest is
	// mostly the base index's pages.
	FullDiff, FullImageReads time.Duration
	// DataBlocks counts the dirty blocks in use that no changed inode, no
	// directory and no fs metadata accounts for: file data written in place
	// with the file's inode left as it was. DataWalk is set when the delta
	// then read the base index for their owners, DataOwners is how many
	// paths it found written that way and DataTime how long it took.
	DataBlocks int
	// DataUnmapped: the image's layout is one the block map cannot read
	// (bigalloc among them), so the check for data written in place was not
	// made.
	DataUnmapped bool
	DataWalk     bool
	DataOwners   int
	// DataUnowned counts the dirty blocks DataBlocks left that the data
	// walk found no owner for, not even among the files with unwritten
	// extents (past maxRawNodes, or a layout it cannot read).
	DataUnowned int
	DataTime    time.Duration
}

// DeltaTimes is the elapsed time of BuildDelta's stages, which add up to the
// whole call. A failed delta's last stage holds the time up to the failure.
// It is apart from DeltaStats, which is equal for equal deltas.
type DeltaTimes struct {
	Prep    time.Duration // geometry, dirty ranges, hidden inodes, the candidates' memory charge
	IGetN   time.Duration // the candidates' inodes, off the image
	ByIno   time.Duration // the candidates' base rows, waits on the pages read ahead included
	Dirents time.Duration // direntOwners
	Rescans time.Duration // the changed directories, their base pages read ahead included
	Rest    time.Duration // deletes, inodes changed in place, data owners, placement, a full diff
}

// maxDirentScan, plus one per candidate inode, bounds how many dirty blocks
// in use outside inode tables, bitmaps and the changed files' extents one
// delta reads to look for directory blocks. Past it the delta diffs a full
// walk instead: the placement check alone cannot see a rename or a new link
// of an inode that stays at its old path too.
//
// On a filesystem with many files that bound is the smaller of the two costs:
// the full walk it falls back to reads the inode of every file in use, so
// scanning as many dirty blocks as the in-use inodes fill (itableBlocksInUse)
// is the most it allows. On a cold image the scan is also bounded in cold
// bytes: a cold read fetches a whole 1 MiB cache block, so the 1 MiB regions
// the dirty blocks touch may not exceed coldBoundFactor times the walk's own bytes
// (walkColdBytes, at least minColdBudget), or the delta falls back ("dirent_cold"). Whether
// the image is cold is measured (imageCold), only once the regions pass the
// bound; a warm image keeps the count bound alone. Data no directory can
// hold is bounded as the scan reads it ("data_cap"). A commit that
// dirties ~1 GiB of data under unlinked or unchanged inodes (a container
// runtime's temp files and database pages) stays a delta on a disk of
// millions of files.
var maxDirentScan = defaultMaxDirentScan // a var for the tests that lower it

const defaultMaxDirentScan = 16384

// BuildDelta turns the fs blocks a commit dirtied into index ops against the
// base index (contract 7.3 step 6). fs is a read-only helper over the new
// image; dirtyFSBlocks are 4 KiB fs block numbers written since the base.
//
// An object is an inode number and its generation: a freed inode number the
// fs hands out again is a new object, so the base's paths of the old one are
// a delete and wherever the new one sits is a create. Changed inodes come
// from dirty inode-table blocks. The directories rescanned against their
// base children are the changed ones, the parents of every object that went
// away, and the owners of the dirty directory blocks, which is how a create
// is found in a directory whose own inode did not change (pt-volfs, unlike
// the kernel, leaves a parent's times alone). Every changed inode still in
// use must end up at a path; if one does not, the delta is replaced by a
// diff of a full walk against the base, so the index never misses a path.
// A file whose blocks the commit wrote changed even when its inode reads the
// same: a write in place whose inode update never reached the image (a
// guest killed after fdatasync, before its journal committed the times; a
// lazytime mount) changes only data blocks. Every such file gets a new
// vid, so a side or sub_path merge applies its data (see dataOwners).
// Every emitted entry carries vid = commitID. The ops go to WriteIndex.
func BuildDelta(ctx context.Context, fs *Volfs, base *Index, dirtyFSBlocks []uint64, commitID string) ([]EntryOp, DeltaStats, error) {
	return BuildDeltaTimed(ctx, fs, base, dirtyFSBlocks, commitID, &DeltaTimes{})
}

// BuildDeltaTimed is BuildDelta, adding each stage's elapsed time to tm, on
// an error too.
func BuildDeltaTimed(ctx context.Context, fs *Volfs, base *Index, dirtyFSBlocks []uint64, commitID string, tm *DeltaTimes) ([]EntryOp, DeltaStats, error) {
	stage, since := &tm.Prep, time.Now()
	enter := func(next *time.Duration) {
		now := time.Now()
		*stage += now.Sub(since)
		stage, since = next, now
	}
	// Deferred first, so it runs last: the read-aheads' stops are counted.
	defer func() { enter(stage) }()
	var st DeltaStats
	vid := VidOf(commitID)
	geo, err := fs.Geometry()
	if err != nil {
		return nil, st, err
	}
	cands := inodesInBlocks(geo, dirtyFSBlocks)
	st.CandidateInodes = len(cands)
	// As ranges, merged as they are read: a rewrite of a whole large volume
	// is a few runs, not a pair per block.
	var dirty blockRanges
	sorted := true
	for _, b := range dirtyFSBlocks {
		n := len(dirty)
		switch {
		case n > 0 && b >= dirty[n-1][0] && b <= dirty[n-1][1]:
			dirty[n-1][1] = max(dirty[n-1][1], b+1)
		default:
			if n > 0 && b < dirty[n-1][0] {
				sorted = false
			}
			dirty = append(dirty, [2]uint64{b, b + 1})
		}
	}
	if !sorted {
		dirty.sort()
	}
	hidden, err := hiddenInodes(fs.img)
	if err != nil {
		return nil, st, err
	}
	d := &deltaRun{ctx: ctx, fs: fs, base: base, vid: vid, now: map[uint32]*Entry{}, emitted: map[string]bool{},
		paths: newPathBudget(ctx), walked: map[uint32]string{}, rescannedAt: map[string]bool{}, hidden: hidden,
		dirty: dirty, bs: uint64(geo.BlockSize), geo: geo, orphanFileIno: orphanFileIno(fs.img)}
	if len(cands) > 0 {
		// The candidates' entries stay loaded for the whole delta: charged
		// before they are read, a commit of millions of new files waits
		// for the host's other walks (ErrWalkBusy) before it loads them.
		d.candBytes = int64(len(cands)) * candidateBytes
		if err := holdOf(ctx).charge(d.candBytes); err != nil {
			return nil, st, err
		}
		enter(&tm.IGetN)
		ents, err := fs.IGetN(cands)
		if err != nil {
			return nil, st, err
		}
		for i, ino := range cands {
			d.now[ino] = ents[i]
		}
	}

	// Which objects stayed, which went away and which are new.
	enter(&tm.ByIno)
	dirs := map[string]bool{}
	var gone []string
	atIno, stopIno := d.warmInos(cands)
	defer stopIno()
	for _, ino := range cands {
		cur := d.now[ino]
		atIno(ino)
		rows, err := base.ByIno(ctx, uint64(ino))
		if err != nil {
			return nil, st, err
		}
		for _, r := range rows {
			if cur != nil && r.Igen == cur.Igen {
				if cur.Type == TypeDir {
					dirs[r.Path] = true
				}
				continue
			}
			// The object at r.Path is gone: its parent's entries changed.
			gone = append(gone, r.Path)
			if r.Path != "" {
				dirs[ParentOf(r.Path)] = true
			}
		}
	}
	stopIno()
	enter(&tm.Dirents)
	scanned, complete, err := d.direntOwners(geo, dirtyFSBlocks, cands, dirs)
	if err != nil {
		return nil, st, err
	}
	st.DirentBlocks = scanned
	st.DataBlocks = len(d.resid)
	st.DataUnmapped = d.unmapped
	if !complete {
		enter(&tm.Rest)
		st.Why = cmp.Or(d.why, "dirent_cap")
		return d.finishFull(st)
	}

	enter(&tm.Rescans)
	// Parents first: a rescan replaces whatever its children's rescans would
	// have said about a path it deletes or walks anew.
	order := make([]string, 0, len(dirs))
	for p := range dirs {
		order = append(order, p)
	}
	sort.Strings(order)
	// A rescan reads p's own row and the page its children start in, and the
	// rescans go in path order: those pages are read ahead.
	plan := make([]int, 0, 2*len(order))
	for _, p := range order {
		plan = append(plan, base.pageOf(p), base.pageOf(childPrefix(p)))
	}
	atPage, stopPages := warmAhead(ctx, pagePlan(plan), base.loadPage)
	defer stopPages()
	for _, p := range order {
		atPage(base.pageOf(childPrefix(p)))
		ino, err := fs.Lookup(p)
		if err != nil {
			if isNotFound(err) {
				continue // gone too: an ancestor's rescan decides it
			}
			return nil, st, err
		}
		e, err := d.entryOf(ino)
		if err != nil {
			return nil, st, err
		}
		if e == nil || e.Type != TypeDir {
			continue
		}
		if err := d.rescan(p, ino); err != nil {
			return nil, st, err
		}
		st.RescannedDirs++
	}
	stopPages()
	enter(&tm.Rest)
	for _, p := range gone {
		if !d.emitted[p] {
			if err := d.delTree(p); err != nil {
				return nil, st, err
			}
		}
	}

	// Changed objects that stayed where no rescan looked: the dirent is the
	// same, only the inode moved on. Their rows are read in ino order and
	// the base entries at their paths in path order, both read ahead; the
	// puts still go in ino order. A base path has one row, so no put here
	// changes what a later candidate's checks see.
	var live []uint32
	for _, ino := range cands {
		if d.now[ino] != nil {
			live = append(live, ino)
		}
	}
	var stayed []pathEntry
	atIno, stopIno = d.warmInos(live)
	defer stopIno()
	for _, ino := range live {
		cur := d.now[ino]
		atIno(ino)
		rows, err := base.ByIno(ctx, uint64(ino))
		if err != nil {
			return nil, st, err
		}
		for _, r := range rows {
			if r.Igen != cur.Igen || d.emitted[r.Path] || d.rescannedAt[r.Path] {
				continue
			}
			if r.Path != "" && d.rescannedAt[ParentOf(r.Path)] {
				continue // the rescan decided this path
			}
			stayed = append(stayed, pathEntry{r.Path, cur})
		}
	}
	stopIno()
	changed, err := d.changedFromBase(stayed)
	if err != nil {
		return nil, st, err
	}
	for i, pe := range stayed {
		if changed[i] {
			if err := d.paths.Charge(len(pe.path)); err != nil {
				return nil, st, err
			}
			d.put(pe.path, pe.e)
		}
	}

	if len(d.resid) > 0 {
		if err := d.dataOwners(&st); err != nil {
			return nil, st, err
		}
	}

	miss, err := d.placed(cands)
	if err != nil {
		return nil, st, err
	}
	if miss != 0 {
		st.Why = fmt.Sprintf("unplaced:%d", miss)
		return d.finishFull(st)
	}
	return d.finish(st)
}

// finishFull replaces the ops with a full diff (see fullDiff).
func (d *deltaRun) finishFull(st DeltaStats) ([]EntryOp, DeltaStats, error) {
	st.FullRescan = true
	start := time.Now()
	err := d.fullDiff()
	st.FullDiff, st.FullImageReads = time.Since(start), d.imageReads
	if err != nil {
		return nil, st, err
	}
	return d.finish(st)
}

func (d *deltaRun) finish(st DeltaStats) ([]EntryOp, DeltaStats, error) {
	for _, op := range d.ops {
		if op.Del {
			st.DeletedPaths++
		} else {
			st.ChangedPaths++
		}
	}
	return d.ops, st, nil
}

type deltaRun struct {
	ctx           context.Context
	fs            *Volfs
	base          *Index
	vid           [16]byte
	now           map[uint32]*Entry
	emitted       map[string]bool
	rescannedAt   map[string]bool   // dir paths compared with their base children
	walked        map[uint32]string // dir inode -> the path it was listed at
	ops           []EntryOp
	paths         *PathBudget
	hidden        map[uint32]bool // inodes the superblock names (journal, orphan file)
	candBytes     int64           // what the loaded candidates (now) are charged
	warming       chan struct{}   // the full diff's page reads ahead, at most readAheadPages in flight
	imageReads    time.Duration   // the full diff's time in ReadDir and IGetN
	dirty         blockRanges     // the commit's dirty fs blocks
	resid         blockRanges     // dirty blocks of file data no changed inode accounts for
	why           string          // what sent direntOwners to the full walk
	unmapped      bool            // the block map cannot read the layout: no data check
	orphanFileIno uint32          // the superblock's orphan file inode, 0: none
	bs            uint64          // fs block size
	geo           Geometry
}

// differs reports whether e (the image's) is another version of the file
// than old (the base's): its inode changed, or the commit wrote one of its
// data blocks.
func (d *deltaRun) differs(e, old *Entry) bool {
	return !e.SameContent(old) || d.wrote(e)
}

// holey reports whether a regular file has bytes below its size that no
// extent of e maps: a hole, or an unwritten (fallocated) extent, which
// pt-volfs leaves out of the index like a hole.
func (d *deltaRun) holey(e *Entry) bool {
	if e.Type != TypeFile || d.bs == 0 {
		return false
	}
	var mapped uint64
	for _, x := range e.Extents {
		mapped += x.Len
	}
	return mapped < (e.Size+d.bs-1)/d.bs*d.bs
}

// wrote reports whether the commit wrote any of a regular file's data blocks.
func (d *deltaRun) wrote(e *Entry) bool {
	if e == nil || e.Type != TypeFile || len(d.dirty) == 0 || d.bs == 0 {
		return false
	}
	for _, x := range e.Extents {
		if x.Len > 0 && d.dirty.overlaps(x.ImageOff/d.bs, (x.ImageOff+x.Len+d.bs-1)/d.bs) {
			return true
		}
	}
	return false
}

// dataOwners puts the base paths of the unchanged inodes whose data blocks
// the commit wrote (resid): their inodes are not candidates, so nothing
// else looked at them. ext4 keeps no block-to-inode map, so the base
// index's extents are read for one: a walk of every path page, run only for
// a commit with such blocks (a write in place whose inode did not follow),
// holding only the files it matches. A file's extents stay as the base has
// them while its inode does not change.
func (d *deltaRun) dataOwners(st *DeltaStats) error {
	start := time.Now()
	st.DataWalk = true
	defer func() { st.DataTime = time.Since(start) }()
	type owner struct {
		path string
		ino  uint32
		igen uint32
		old  *Entry // the base's entry, for a file found by its inode's blocks
	}
	var found []owner
	plan := make([]int, len(d.base.Root.Pages))
	for i := range plan {
		plan[i] = i
	}
	walk := func(fn func(e *Entry)) error {
		before, stop := d.warmPages(plan)
		defer stop()
		n := 0
		err := d.base.walk(d.ctx, "", func(e *Entry) bool {
			if n++; n%65536 == 0 {
				Progressed(d.ctx)
			}
			if e.Type == TypeFile && e.Ino <= uint64(^uint32(0)) && !d.emitted[e.Path] {
				fn(e)
			}
			return true
		}, before)
		stop()
		if err != nil {
			return err
		}
		return d.ctx.Err()
	}
	if err := walk(func(e *Entry) {
		if d.wrote(e) {
			found = append(found, owner{path: e.Path, ino: uint32(e.Ino), igen: e.Igen})
		}
	}); err != nil {
		return err
	}
	// What the found files' own inodes do not hold (their data, extent
	// nodes, xattr block, read off the image) has no owner the base's
	// extents name: a write into an unwritten (fallocated) extent, which
	// pt-volfs leaves out of the index like a hole. Under an extent tree
	// deeper than the inode, it changes only that block and the leaf
	// that marks it written. The base is walked again, only then, for
	// the files with bytes below their size that no extent maps, and
	// each one's inode is read off the image for those blocks (leaf and
	// unwritten extents included). Only the files that hold one are kept.
	raw := newRawInodes(d.fs.img, d.geo)
	inos := make([]uint32, 0, len(found))
	for _, o := range found {
		inos = append(inos, o.ino)
	}
	sort.Slice(inos, func(i, j int) bool { return inos[i] < inos[j] })
	var left []uint64
	for _, r := range d.resid {
		for b := r[0]; b < r[1]; b++ {
			left = append(left, b)
		}
	}
	if left = raw.unowned(left, inos); len(left) > 0 {
		held := make([]bool, len(left))
		nheld := 0
		if err := walk(func(e *Entry) {
			if nheld == len(left) || d.wrote(e) || !d.holey(e) {
				return
			}
			hit := false
			raw.fileBlocks(uint32(e.Ino), func(lo, hi uint64) {
				for i := sort.Search(len(left), func(i int) bool { return left[i] >= lo }); i < len(left) && left[i] < hi; i++ {
					hit = true
					if !held[i] {
						held[i] = true
						nheld++
					}
				}
			})
			if hit {
				old := *e
				old.Extents = append([]Extent(nil), e.Extents...)
				old.Xattrs = append([]byte(nil), e.Xattrs...)
				found = append(found, owner{path: e.Path, ino: uint32(e.Ino), igen: e.Igen, old: &old})
			}
		}); err != nil {
			return err
		}
		st.DataUnowned = len(left) - nheld
	}
	var missing []uint32
	asked := map[uint32]bool{}
	for _, o := range found {
		if _, ok := d.now[o.ino]; !ok && !asked[o.ino] {
			asked[o.ino] = true
			missing = append(missing, o.ino)
		}
	}
	if len(missing) > 0 {
		es, err := d.fs.IGetN(missing)
		if err != nil {
			return err
		}
		for i, ino := range missing {
			d.now[ino] = es[i]
		}
	}
	for _, o := range found {
		cur := d.now[o.ino]
		// A changed object was decided as a candidate already; this is
		// the same file at the same path, only its data written.
		if cur == nil || cur.Igen != o.igen || cur.Type != TypeFile || d.emitted[o.path] {
			continue
		}
		// One found by its inode's blocks changed only if it now reads
		// otherwise: data written into an unwritten extent whose leaf
		// still marks it unwritten is not the file's.
		if o.old != nil && cur.SameContent(o.old) || o.old == nil && !d.wrote(cur) {
			continue
		}
		if err := d.paths.Charge(len(o.path)); err != nil {
			return err
		}
		d.put(o.path, cur)
		st.DataOwners++
	}
	return nil
}

// candidateBytes is what one loaded candidate inode is charged: its entry,
// extents and slot in deltaRun.now (about 230 bytes measured over files of
// one extent).
const candidateBytes = 256

func isNotFound(err error) bool {
	return errors.Is(err, syscall.ENOENT) || errors.Is(err, syscall.ENOTDIR)
}

func (d *deltaRun) put(path string, e *Entry) {
	cp := *e
	cp.Path = path
	cp.Vid = d.vid
	d.ops = append(d.ops, EntryOp{Entry: &cp})
	d.emitted[path] = true
}

func (d *deltaRun) delTree(path string) error {
	return d.base.Walk(d.ctx, path, func(e *Entry) bool {
		d.ops = append(d.ops, EntryOp{Del: true, Path: e.Path})
		d.emitted[e.Path] = true
		return true
	})
}

// entryOf returns the current entry of ino, reading it when the dirty set did
// not cover it.
func (d *deltaRun) entryOf(ino uint32) (*Entry, error) {
	if e, ok := d.now[ino]; ok {
		return e, nil
	}
	es, err := d.fs.IGetN([]uint32{ino})
	if err != nil {
		return nil, err
	}
	d.now[ino] = es[0]
	return es[0], nil
}

// warmInos reads ahead the ino pages ByIno reads for inos, which the caller
// then asks for in that (ascending) order, calling at before each.
func (d *deltaRun) warmInos(inos []uint32) (at func(ino uint32), stop func()) {
	plan := make([]int, len(inos))
	for i, ino := range inos {
		plan[i] = d.base.inoPageOf(uint64(ino))
	}
	atPage, stop := warmAhead(d.ctx, pagePlan(plan), d.base.loadInoPage)
	return func(ino uint32) { atPage(d.base.inoPageOf(uint64(ino))) }, stop
}

type pathEntry struct {
	path string
	e    *Entry
}

// changedFromBase reports, for each of pes, whether the base holds its path
// with other content than its entry. The paths are looked up in path order,
// their pages read ahead.
func (d *deltaRun) changedFromBase(pes []pathEntry) ([]bool, error) {
	ord := make([]int, len(pes))
	plan := make([]int, len(pes))
	for i := range pes {
		ord[i] = i
		plan[i] = d.base.pageOf(pes[i].path)
	}
	sort.Slice(ord, func(a, b int) bool { return pes[ord[a]].path < pes[ord[b]].path })
	at, stop := warmAhead(d.ctx, pagePlan(plan), d.base.loadPage)
	defer stop()
	out := make([]bool, len(pes))
	for _, i := range ord {
		at(d.base.pageOf(pes[i].path))
		old, ok, err := d.base.Lookup(d.ctx, pes[i].path)
		if err != nil {
			return nil, err
		}
		out[i] = ok && d.differs(pes[i].e, old)
	}
	return out, nil
}

// rescan compares dir's current dirents with its base children.
func (d *deltaRun) rescan(dir string, ino uint32) error {
	if d.rescannedAt[dir] {
		return nil
	}
	if at, ok := d.walked[ino]; ok && at == dir {
		// An ancestor's rescan listed this dir anew (addNew): its entries
		// are already emitted from the image. Comparing them again with the
		// base children would delete a replaced child's subtree after
		// addNew put it, and addNew would not walk it a second time.
		d.rescannedAt[dir] = true
		return nil
	}
	d.rescannedAt[dir] = true
	d.walked[ino] = dir
	cur, err := d.fs.ReadDir(ino)
	if err != nil {
		return err
	}
	// A directory that holds subtrees (a data root's layers) has its base
	// children on many pages: the ones a listing is likely to read go ahead
	// of it, side by side.
	before, stop := d.warmPages(d.base.childPages(dir))
	baseKids, err := d.base.children(d.ctx, dir, "", 0, before)
	stop()
	if err != nil {
		return err
	}
	// The directory is read on both sides: progress, for a watchdog over a
	// warm diff that asks the store nothing. A wedged pt-volfs never gets
	// here.
	Progressed(d.ctx)
	byName := make(map[string]*Entry, len(baseKids))
	for i := range baseKids {
		byName[BaseOf(baseKids[i].Path)] = &baseKids[i]
	}
	// The dir's own entry.
	if self, err := d.entryOf(ino); err != nil {
		return err
	} else if self != nil {
		old, ok, err := d.base.Lookup(d.ctx, dir)
		if err != nil {
			return err
		}
		if !ok || !self.SameContent(old) {
			if err := d.paths.Charge(len(dir)); err != nil {
				return err
			}
			d.put(dir, self)
		}
	}
	// Only the children that changed are kept, and charged: an unchanged
	// child is compared at its base path, never built. A directory of a
	// million files rescanned for one new file costs the one.
	seen := make(map[string]bool, len(cur))
	var fresh []DirEnt
	for _, de := range cur {
		seen[de.Name] = true
		if !d.paths.Fits(dir, de.Name) {
			continue // too long for the index, which never held it
		}
		old := byName[de.Name]
		e, known := d.now[de.Ino]
		if old != nil && uint64(de.Ino) == old.Ino && (!known || (e != nil && e.Igen == old.Igen)) {
			// The same object. The inode itself may still have changed.
			if known && e != nil && d.differs(e, old) {
				if err := d.paths.Charge(len(old.Path)); err != nil {
					return err
				}
				d.put(old.Path, e)
			}
			continue
		}
		if old != nil {
			// Replaced: whatever the base had below it is gone.
			if err := d.delTree(old.Path); err != nil {
				return err
			}
		}
		fresh = append(fresh, de)
	}
	for name, old := range byName {
		if !seen[name] {
			if err := d.delTree(old.Path); err != nil {
				return err
			}
		}
	}
	return d.addNew(dir, fresh)
}

// addNew emits entries for dirents that are new at dir, walking new dirs.
func (d *deltaRun) addNew(dir string, des []DirEnt) error {
	if len(des) == 0 {
		return nil
	}
	if err := d.ctx.Err(); err != nil {
		return err
	}
	var missing []uint32
	for _, de := range des {
		if _, ok := d.now[de.Ino]; !ok {
			missing = append(missing, de.Ino)
		}
	}
	if len(missing) > 0 {
		es, err := d.fs.IGetN(missing)
		if err != nil {
			return err
		}
		for i, ino := range missing {
			d.now[ino] = es[i]
		}
	}
	for _, de := range des {
		e := d.now[de.Ino]
		if e == nil {
			continue // a dirent to a free inode: skip it rather than index garbage
		}
		p, ok, err := d.paths.Join(dir, de.Name)
		if err != nil {
			return err
		}
		if !ok {
			continue // too long for the index: neither it nor its subtree is built
		}
		d.put(p, e)
		if e.Type != TypeDir {
			continue
		}
		if at, ok := d.walked[de.Ino]; ok && (at == p || IsUnder(p, at)) {
			continue // listed here already, or a dir cycle in a damaged image
		}
		d.walked[de.Ino] = p
		kids, err := d.fs.ReadDir(de.Ino)
		if err != nil {
			return err
		}
		Progressed(d.ctx) // a new subtree is walked locally, as diffDir's is
		if err := d.addNew(p, kids); err != nil {
			return err
		}
	}
	return nil
}

// placed returns the first changed inode still in use that is at no path in
// the base with the ops applied, 0 when there is none. A miss means a
// directory changed that no rescan found.
func (d *deltaRun) placed(cands []uint32) (uint32, error) {
	final := make(map[string]*EntryOp, len(d.ops))
	for i := range d.ops {
		final[d.ops[i].key()] = &d.ops[i]
	}
	at := map[uint32]bool{}
	for _, op := range final {
		if !op.Del && op.Entry.Ino <= uint64(^uint32(0)) {
			if cur := d.now[uint32(op.Entry.Ino)]; cur != nil && cur.Igen == op.Entry.Igen {
				at[uint32(op.Entry.Ino)] = true
			}
		}
	}
	sfs, err := d.fs.StatFS()
	if err != nil {
		return 0, err
	}
	var check []uint32
	for _, ino := range cands {
		cur := d.now[ino]
		if cur == nil || at[ino] || (ino != rootIno && ino < sfs.FirstIno) || d.hidden[ino] {
			continue // free, placed by the ops, or an inode no path names
		}
		check = append(check, ino)
	}
	atIno, stop := d.warmInos(check)
	defer stop()
	for _, ino := range check {
		cur := d.now[ino]
		atIno(ino)
		rows, err := d.base.ByIno(d.ctx, uint64(ino))
		if err != nil {
			return 0, err
		}
		kept := false
		for _, r := range rows {
			if r.Igen == cur.Igen && final[r.Path] == nil {
				kept = true
				break
			}
		}
		if !kept {
			return ino, nil
		}
	}
	return 0, nil
}

const rootIno = 2

// blockRanges is a set of [start, end) block ranges.
type blockRanges [][2]uint64

// sort orders the ranges and merges the ones that touch, for has.
func (r *blockRanges) sort() {
	x := *r
	sort.Slice(x, func(i, j int) bool { return x[i][0] < x[j][0] })
	out := x[:0]
	for _, v := range x {
		if n := len(out); n > 0 && v[0] <= out[n-1][1] {
			out[n-1][1] = max(out[n-1][1], v[1])
			continue
		}
		out = append(out, v)
	}
	*r = out
}

func (r blockRanges) has(b uint64) bool {
	i := sort.Search(len(r), func(i int) bool { return r[i][1] > b })
	return i < len(r) && r[i][0] <= b
}

// overlaps reports whether any block of [lo, hi) is in the (sorted) set.
func (r blockRanges) overlaps(lo, hi uint64) bool {
	i := sort.Search(len(r), func(i int) bool { return r[i][1] > lo })
	return i < len(r) && r[i][0] < hi
}

// fullDiff replaces the ops with a diff of the whole image against the
// base: exact whatever changed, at the cost of reading every directory. It
// goes directory by directory, comparing each one's entries with its base
// children, so what it holds follows the changes and the depth of the tree,
// not its size: a tree of millions of unchanged files costs reads, never the
// path budget (a full walk built every path first and outgrew it).
func (d *deltaRun) fullDiff() error {
	// Nothing of the delta is read again: its candidates (every inode of a
	// commit of millions of new files) and its ops go before the walk.
	d.ops = nil
	d.now, d.emitted, d.walked, d.rescannedAt = nil, nil, nil, nil
	holdOf(d.ctx).release(d.candBytes)
	d.candBytes = 0
	d.paths.drop()
	d.paths = newPathBudget(d.ctx)
	root, err := d.fs.Stat("")
	if err != nil {
		return err
	}
	old, ok, err := d.base.Lookup(d.ctx, "")
	if err != nil {
		return err
	}
	if !ok || !root.SameContent(old) {
		d.keep("", root)
	}
	return d.diffDir("", uint32(root.Ino), map[uint32]bool{uint32(root.Ino): true})
}

// keep emits e at path (a full diff's put: no emitted bookkeeping).
func (d *deltaRun) keep(path string, e *Entry) {
	e.Path, e.Vid = path, d.vid
	d.ops = append(d.ops, EntryOp{Entry: e})
}

// delBelow deletes every base path under dir, and dir itself with self.
// The pages the walk reads are read ahead: dir's, then from the one its
// first descendant sorts into to the one after its last path (the walk
// skips the pages between, which hold only siblings such as "dir.bak").
func (d *deltaRun) delBelow(dir string, self bool) error {
	var plan []int
	if a, b := d.base.pageOf(dir), d.base.pageOf(dir+"0"); a < b {
		plan = append(plan, a)
		for pi := d.base.pageOf(dir + "/"); pi <= b; pi++ {
			plan = append(plan, pi)
		}
	}
	before, stop := d.warmPages(plan)
	defer stop()
	return d.base.walk(d.ctx, dir, func(e *Entry) bool {
		if self || e.Path != dir {
			d.ops = append(d.ops, EntryOp{Del: true, Path: e.Path})
		}
		return true
	}, before)
}

// warmPages reads the pages of plan ahead into the page cache, for a
// reader that calls before(pi) ahead of each page it reads (Iter.before).
// The read-aheads of every directory the walk is in share one bound of
// readAheadPages reads in flight. No result changes: the reader still reads
// every page through the cache and loads one itself that is not there (see
// warmAhead). A page the cache holds is not read again, which is decided as
// the read-ahead comes to it. before is nil when the cache holds all but
// one of the pages: nothing is left to overlap. stop cancels the loads
// still running and waits for them.
func (d *deltaRun) warmPages(plan []int) (before func(pi int), stop func()) {
	plan = pagePlan(plan)
	cold := 0
	for _, pi := range plan {
		if _, ok := pageCache.get(d.base.Root.Pages[pi].Sha.String()); !ok {
			if cold++; cold == 2 {
				break
			}
		}
	}
	if cold < 2 {
		return nil, func() {}
	}
	if d.warming == nil {
		d.warming = make(chan struct{}, readAheadPages)
	}
	// The pages land in the cache; the read-ahead holds none of them.
	return warmAhead(d.ctx, plan, func(ctx context.Context, pi int) (struct{}, error) {
		select {
		case d.warming <- struct{}{}:
		case <-ctx.Done():
			return struct{}{}, ctx.Err()
		}
		defer func() { <-d.warming }()
		if !takeWarm(ctx) {
			return struct{}{}, ctx.Err()
		}
		defer giveWarm()
		_, err := d.base.loadPage(ctx, pi)
		return struct{}{}, err
	})
}

// childLess orders paths of one directory's children as the index orders
// their subtrees: by path + "/", in which "b/" sorts after "b-c/" and "b.d/".
func childLess(a, b string) bool {
	n := min(len(a), len(b))
	if a[:n] != b[:n] {
		return a[:n] < b[:n]
	}
	switch {
	case len(a) == len(b):
		return false
	case len(a) < len(b):
		return '/' < b[n]
	default:
		return a[n] < '/'
	}
}

// diffDir compares the directory ino, at dir, with dir's base children and
// recurses into its subdirectories. seen holds the directory inodes already
// listed: a directory a damaged image links twice is listed once, as a full
// walk does. Which link holds its subtree is the one the walk lists first,
// in index order: on such an image the serial walk in image order, and
// FullIndex, can pick another link.
func (d *deltaRun) diffDir(dir string, ino uint32, seen map[uint32]bool) error {
	if err := d.ctx.Err(); err != nil {
		return err
	}
	start := time.Now()
	des, err := d.fs.ReadDir(ino)
	if err != nil {
		return err
	}
	inos := make([]uint32, len(des))
	for i, de := range des {
		inos[i] = de.Ino
	}
	ents, err := d.fs.IGetN(inos)
	d.imageReads += time.Since(start)
	if err != nil {
		return err
	}
	// The base children are read off the pages the listing says they are
	// in: dir's first, each name's, and for a directory the one after its
	// subtree, where the listing goes on. They are read ahead when dir's
	// subtree spans more than one page.
	prefix := childPrefix(dir)
	var plan []int
	a, b := d.base.pageOf(prefix), d.base.pageOf(dir+"0")
	if dir == "" {
		b = len(d.base.Root.Pages) - 1
	}
	if a < b {
		plan = append(plan, a)
		for i, de := range des {
			if ents[i] == nil {
				continue
			}
			plan = append(plan, d.base.pageOf(prefix+de.Name))
			if ents[i].Type == TypeDir {
				plan = append(plan, d.base.pageOf(prefix+de.Name+"0"))
			}
		}
	}
	before, stop := d.warmPages(plan)
	baseKids, err := d.base.children(d.ctx, dir, "", 0, before)
	stop()
	if err != nil {
		return err
	}
	// The directory is read on both sides: progress, for a watchdog over a
	// warm diff that asks the store nothing. A wedged pt-volfs never gets
	// here.
	Progressed(d.ctx)
	byName := make(map[string]*Entry, len(baseKids))
	for i := range baseKids {
		byName[BaseOf(baseKids[i].Path)] = &baseKids[i]
	}
	present := make(map[string]bool, len(des))
	type sub struct {
		path string
		ino  uint32
	}
	var subs []sub
	for i, de := range des {
		e := ents[i]
		if e == nil {
			continue // a dirent to a free inode: a full walk skips it too
		}
		old := byName[de.Name]
		var p string
		if old != nil {
			p = old.Path
		} else {
			var ok bool
			if p, ok, err = d.paths.Join(dir, de.Name); err != nil {
				return err
			} else if !ok {
				continue // too long for the index: neither it nor its subtree is built
			}
		}
		present[de.Name] = true
		if old == nil || d.differs(e, old) {
			if old != nil {
				// Kept by the ops: charged like a path the walk built.
				if err := d.paths.Charge(len(p)); err != nil {
					return err
				}
			}
			d.keep(p, e)
		}
		if e.Type != TypeDir || seen[de.Ino] {
			if old != nil && old.Type == TypeDir {
				// A directory replaced by a file (or a second link to a
				// directory listed elsewhere): nothing of the base stays below.
				if err := d.delBelow(p, false); err != nil {
					return err
				}
			}
			continue
		}
		seen[de.Ino] = true
		subs = append(subs, sub{p, de.Ino})
	}
	for name, old := range byName {
		if !present[name] {
			if err := d.delBelow(old.Path, true); err != nil {
				return err
			}
		}
	}
	// The listing goes before the recursion: only the subdirectories stay
	// held while the tree below is walked.
	des, ents, baseKids, byName, present, plan = nil, nil, nil, nil, nil, nil
	// The subdirectories go in the index's order, so the walk reads the
	// base's pages front to back, and the page each one's listing starts in
	// is read ahead.
	sort.Slice(subs, func(i, j int) bool { return childLess(subs[i].path, subs[j].path) })
	for _, s := range subs {
		plan = append(plan, d.base.pageOf(childPrefix(s.path)))
	}
	before, stop = d.warmPages(plan)
	defer stop()
	for _, s := range subs {
		if before != nil {
			before(d.base.pageOf(childPrefix(s.path)))
		}
		if err := d.diffDir(s.path, s.ino, seen); err != nil {
			return err
		}
	}
	return nil
}

// direntOwners reads the dirty blocks in use that are neither inode tables
// nor the changed files' data, and adds to dirs the base path of each directory one
// of them is a directory block of. pt-volfs and some guests change a
// directory's entries without its inode; this is how such a directory is
// found. The owner is read off the block's own entries: "." in a first
// block, else the base path of an entry still there, else of a removed one
// whose bytes the block still holds. It returns how many blocks it read, and
// false when there were more than its bound to read and it read none.
func (d *deltaRun) direntOwners(g Geometry, dirty []uint64, cands []uint32, dirs map[string]bool) (int, bool, error) {
	if g.BlockSize == 0 || len(dirty) == 0 {
		return 0, true, nil
	}
	bs := uint64(g.BlockSize)
	var skip blockRanges
	for _, loc := range g.ItableLoc {
		if loc != 0 {
			skip = append(skip, [2]uint64{loc, loc + uint64(g.ItableBlocks)})
		}
	}
	data := func(e *Entry) {
		if e == nil || e.Type != TypeFile {
			return
		}
		for _, x := range e.Extents {
			if x.Len > 0 {
				skip = append(skip, [2]uint64{x.ImageOff / bs, (x.ImageOff + x.Len + bs - 1) / bs})
			}
		}
	}
	for _, ino := range cands {
		data(d.now[ino])
	}
	// The journal's blocks hold copies of other blocks, directories' among
	// them: they name no owner of their own. Nor do the orphan file's and
	// the quota files'.
	var orphanFile *Entry
	if len(d.hidden) > 0 {
		inos := make([]uint32, 0, len(d.hidden))
		for ino := range d.hidden {
			inos = append(inos, ino)
		}
		es, err := d.fs.IGetN(inos)
		if err != nil {
			return 0, false, err
		}
		for i, e := range es {
			data(e)
			if e != nil && inos[i] == d.orphanFileIno {
				orphanFile = e
			}
		}
	}
	skip.sort()
	// A block free in the image's bitmap is in no directory: a directory
	// whose blocks were freed changed its own inode, which is a candidate.
	// The guest mounts with discard, so a commit that deletes files dirties
	// every block they held; those are most of what is left here.
	bm := newBlockMap(d.fs.img, g.BlockSize)
	var todo []uint64
	for _, b := range dirty {
		if !skip.has(b) && bm.used(b) {
			todo = append(todo, b)
		}
	}
	// The bound grows with the change: a commit of many new directories
	// (an image layer unpacked) dirties a directory block for each, and
	// each is a candidate too. A bound of 0 or less (tests) reads none.
	//
	// A block count is not what costs: a cold read fetches a whole 1 MiB
	// cache block, so a scan of dirty blocks spread over the image costs a
	// fetch for each region they touch, where the walk it avoids reads the
	// inode tables in order. On top of the count, the regions the scan
	// touches are bounded by the walk's own cold bytes (walkColdBytes). A
	// StatFS that fails leaves the bound as it was.
	limit := maxDirentScan
	coldCap := int64(-1)
	dataCap := -1 // blocks the scan may find that no directory can be
	if limit >= defaultMaxDirentScan {
		// A StatFS that fails leaves both bounds as they were: the count
		// limit, and no cold bound.
		if sfs, err := d.statFS(); err == nil {
			limit = max(limit, itableBlocksInUse(g, sfs))
			coldCap = max(coldBoundFactor*walkColdBytes(g, sfs), minColdBudget)
		}
		dataCap = defaultMaxDirentScan + len(cands)
	}
	if limit > 0 {
		limit += len(cands)
	}
	// The cold bound is for an image that is cold: it prices the regions
	// as fetches. Over the bound, a few of the regions are read and timed
	// first (once), and a warm image (the regions in the mount's cache or
	// L1) keeps the count bound alone, as a warm commit always had.
	probed, cold := false, false
	over := func() bool {
		if len(todo) > limit {
			return true
		}
		if coldCap < 0 || coldRegions(todo, bs)*imageWarmRegion <= coldCap {
			return false
		}
		if !probed {
			probed, cold = true, d.imageCold(todo, bs)
		}
		return cold
	}
	var meta blockRanges
	metaRead := false
	if over() {
		// Allocations across many groups dirty each one's bitmaps and
		// descriptor block. Those are found by reading every descriptor,
		// so only when the scan would otherwise give up.
		meta, metaRead = bm.metadata(), true
		kept := todo[:0]
		for _, b := range todo {
			if !meta.has(b) {
				kept = append(kept, b)
			}
		}
		todo = kept
	}
	if over() {
		if len(todo) > limit {
			d.why = "dirent_cap"
		} else {
			d.why = "dirent_cold"
		}
		return 0, false, nil
	}
	warmedTo := 0
	// The blocks go a batch at a time: each batch's blocks are parsed, the
	// ino pages their owners are most likely read off (".", else the first
	// entry) read ahead together, and then the blocks decided one by one as
	// before. A block that needs more rows reads those pages itself.
	type dirBlock struct {
		live, old []DirEnt
		dot       uint32
	}
	var maybe []uint64
	// The data bound as an input bound: a scan of more blocks than the
	// bound first sets aside what the inodes in use with no link hold (an
	// unlinked-open file's data is accounted for and feeds no data walk),
	// and then counts the blocks that parse as no directory's among the
	// rest as it reads them.
	var unacct map[uint64]struct{}
	if dataCap >= 0 && len(todo) > dataCap && bm.ok {
		raw := newRawInodes(d.fs.img, g)
		orphans := orphanInodes(d.fs.img, raw, orphanFile)
		sort.Slice(orphans, func(i, j int) bool { return orphans[i] < orphans[j] })
		rest := raw.unowned(todo, orphans)
		unacct = make(map[uint64]struct{}, len(rest))
		for _, b := range rest {
			unacct[b] = struct{}{}
		}
	}
	nonDir := 0
	owners := map[uint32]bool{}
	buf := make([]byte, bs)
	for i := 0; i < len(todo); i += direntBatch {
		if i >= warmedTo {
			// The cache blocks of the next window are fetched side by
			// side, just ahead of the scan that reads them: a window
			// is far below what a mount's cache holds, so none is
			// evicted before it is read.
			warmedTo = warmWindow(todo, i, bs)
			d.warmImage(todo[i:warmedTo], bs)
		}
		var blocks []dirBlock
		var plan []int
		for _, b := range todo[i:min(i+direntBatch, len(todo))] {
			if _, err := d.fs.img.ReadAt(buf, int64(b*bs)); err != nil {
				return 0, false, err
			}
			live, dot, old, ok := parseDirBlock(buf)
			// Every block here may be file data written in place under an
			// inode that did not change, a directory block or an extent
			// node or xattr block included: what one looks like proves
			// nothing (a file of int32s parses as a directory block, a
			// file can hold an ext4 image). Each must be held by an inode
			// the commit changed, a directory its entries name, or an
			// inode in use with no link; see unownedData.
			maybe = append(maybe, b)
			if !ok {
				if _, in := unacct[b]; in {
					nonDir++
				}
				continue
			}
			blocks = append(blocks, dirBlock{live, old, dot})
			switch {
			case dot != 0:
				plan = append(plan, d.base.inoPageOf(uint64(dot)))
			case len(live) > 0:
				plan = append(plan, d.base.inoPageOf(uint64(live[0].Ino)))
			case len(old) > 0:
				plan = append(plan, d.base.inoPageOf(uint64(old[0].Ino)))
			}
		}
		// Blocks that are no directory's and no orphan's are data no
		// inode accounts for, bar the few extent nodes and xattr blocks of
		// the changed inodes: past the data bound the full walk is cheaper
		// than the data walk they would feed, so the scan stops here
		// rather than after reading every block. A fallback is always the
		// right index; this one is only the cheaper.
		if unacct != nil && nonDir > dataCap {
			d.resid, d.why = nil, "data_cap"
			return 0, false, nil
		}
		at, stop := warmAhead(d.ctx, pagePlan(plan), d.base.loadInoPage)
		at(math.MaxInt)
		stop()
		for _, blk := range blocks {
			owner, err := d.direntOwner(blk.live, blk.dot, blk.old, dirs)
			if err != nil {
				return 0, false, err
			}
			if owner != 0 {
				owners[owner] = true
			}
		}
		if end := i + direntBatch; end%direntProgress == 0 || end >= len(todo) {
			Progressed(d.ctx)
		}
	}
	if len(maybe) > 0 {
		if !metaRead {
			meta = bm.metadata()
		}
		for _, b := range d.unownedData(g, bm, meta, maybe, cands, owners, orphanFile) {
			d.resid = append(d.resid, [2]uint64{b, b + 1})
		}
		// What no inode accounts for goes to the data walk, which reads
		// the base's pages for the files that hold it: past a bound it
		// is the full walk that is cheaper than that.
		if dataCap >= 0 && len(d.resid) > dataCap {
			d.resid, d.why = nil, "data_cap"
			return 0, false, nil
		}
	}
	return len(todo), true, nil
}

// itableBlocksInUse is how many fs blocks the inodes in use fill: the least
// a full walk of the filesystem reads of its inode tables.
func itableBlocksInUse(g Geometry, s StatFS) int {
	if g.BlockSize == 0 {
		return 0
	}
	return int((uint64(s.Files())*uint64(g.InodeSize) + uint64(g.BlockSize) - 1) / uint64(g.BlockSize))
}

// unownedData returns the blocks of maybe (dirty, in use, sorted) that no
// inode accounts for, so file data an unchanged inode holds: not the
// superblock, a group's descriptor or bitmaps (an allocation anywhere in the
// group dirties them), nor a block held by a changed inode (whatever its
// type: a slow symlink's target, a directory's entries, an extent node, an
// xattr block), by a directory a block's entries name, or by an inode in use
// with no link (an unlinked file still open, an O_TMPFILE). Those inodes'
// blocks are read off the image's own inodes, which pt-volfs reports only for
// regular files at a path. With a layout the block map cannot read (bigalloc
// among them) a group's metadata and its free blocks cannot be told from
// data: nothing is returned, and the delta stays as it was without the data
// check (DeltaStats.DataUnmapped).
func (d *deltaRun) unownedData(g Geometry, bm *blockMap, meta blockRanges, maybe []uint64, cands []uint32, owners map[uint32]bool, orphanFile *Entry) []uint64 {
	if !bm.ok {
		d.unmapped = true
		return nil
	}
	kept := maybe[:0:0]
	for _, b := range maybe {
		if b != 0 && !meta.has(b) && bm.vouched(b) {
			kept = append(kept, b)
		}
	}
	if len(kept) == 0 {
		return nil
	}
	raw := newRawInodes(d.fs.img, g)
	// The directories first: most of what is here is their blocks, and the
	// changed inodes (every one of a commit of many files) are read only
	// for what the directories leave.
	dirInos := make([]uint32, 0, len(owners))
	for ino := range owners {
		dirInos = append(dirInos, ino)
	}
	sort.Slice(dirInos, func(i, j int) bool { return dirInos[i] < dirInos[j] })
	if kept = raw.unowned(kept, dirInos); len(kept) == 0 {
		return nil
	}
	inos := append(append([]uint32(nil), cands...), orphanInodes(d.fs.img, raw, orphanFile)...)
	sort.Slice(inos, func(i, j int) bool { return inos[i] < inos[j] })
	return raw.unowned(kept, inos)
}

// imageWarmRegion is the span one cold read of the image fetches whole (a
// mount's cache block), and imageWarmMin how many such spans a scan must
// touch before they are read ahead. A window of the scan is
// warmWindowRegions of them. minColdBudget is the least of cold bytes a
// dirent scan may touch: what the walk costs on a small filesystem is
// smaller than that, and so is what the scan is worth.
const (
	// coldBoundFactor: see walkColdBytes.
	coldBoundFactor   = 4
	imageWarmRegion   = 1 << 20
	imageWarmMin      = 8
	warmWindowRegions = 64
	// direntBytes is what a directory entry is counted at in a walk's bytes.
	direntBytes = 32
)

// minColdBudget is a var for the tests that lower it; testStatFS, when set,
// replaces the helper's StatFS for the dirent scan's bound.
var (
	minColdBudget int64 = 64 << 20
	testStatFS    func() (StatFS, error)
)

// statFS is the filesystem's usage, from the helper unless a test set it.
func (d *deltaRun) statFS() (StatFS, error) {
	if testStatFS != nil {
		return testStatFS()
	}
	return d.fs.StatFS()
}

// walkColdBytes estimates what a full walk reads of a cold image at least:
// the inodes in use and their directory entries.
func walkColdBytes(g Geometry, s StatFS) int64 {
	return s.Files() * int64(uint64(g.InodeSize)+direntBytes)
}

// coldBoundFactor is how many times the walk's bytes a cold scan may fetch.
// The scan's fetches are warmed readAheadPages wide, side by side, where the
// walk reads the inode tables a batch at a time, so a byte of the scan costs
// less than a byte of the walk: measured on the 800-region case below, a
// cold scan of 1.3x the walk's bytes took a sixth of the walk's time.

// coldRegions counts the 1 MiB cache blocks blocks (sorted) touch.
func coldRegions(blocks []uint64, bs uint64) int64 {
	var n, last int64 = 0, -1
	for _, b := range blocks {
		if r := int64(b * bs / imageWarmRegion); r != last {
			n++
			last = r
		}
	}
	return n
}

// warmWindow is where the window of blocks that starts at from ends: whole
// scan batches (direntBatch blocks), as many as touch at most
// warmWindowRegions cache blocks, and at least one.
func warmWindow(blocks []uint64, from int, bs uint64) int {
	end, regions := from, int64(0)
	for end < len(blocks) {
		next := min(end+direntBatch, len(blocks))
		n := coldRegions(blocks[end:next], bs)
		if end > from && regions+n > warmWindowRegions {
			break
		}
		regions, end = regions+n, next
	}
	return end
}

// hostWarm bounds the speculative reads (the image's cache blocks and the
// index's pages) every commit on the host has in flight at once, so that a
// few large commits cannot queue enough of them to delay the reads a guest
// is waiting on. Each read still takes a slot of the store's request budget
// (the host-wide fairSem) under its commit's lane, as the read it stands in
// for does, so a commit's warm reads and its own share one fair share.
var hostWarm = make(chan struct{}, 2*readAheadPages)

// takeWarm waits for a slot of hostWarm; false when ctx ended first.
func takeWarm(ctx context.Context) bool {
	select {
	case hostWarm <- struct{}{}:
		return true
	case <-ctx.Done():
		return false
	}
}

func giveWarm() { <-hostWarm }

// coldProbeSamples is how many cache blocks imageCold times, and
// coldReadMin the median read time that calls the image cold: a cache hit
// is memory, a fetch of a 1 MiB block from the store is not.
const (
	coldProbeSamples = 8
	coldReadMin      = 2 * time.Millisecond
)

// imageCold reads a block in each of up to coldProbeSamples cache blocks the
// scan will touch, spread over blocks and side by side, and reports whether
// the median read took coldReadMin or more. The reads are the scan's own
// first reads of those blocks, so a warm image loses nothing and a cold one
// has fetched them. An ended context, or too few regions to sample, is not
// cold.
func (d *deltaRun) imageCold(blocks []uint64, bs uint64) bool {
	var heads []uint64
	last := int64(-1)
	for _, b := range blocks {
		if r := int64(b * bs / imageWarmRegion); r != last {
			heads = append(heads, b)
			last = r
		}
	}
	if len(heads) < coldProbeSamples {
		return false
	}
	took := make([]time.Duration, coldProbeSamples)
	var wg sync.WaitGroup
	for i := range took {
		if !takeWarm(d.ctx) {
			break
		}
		b := heads[i*len(heads)/coldProbeSamples]
		wg.Add(1)
		go func() {
			defer func() { giveWarm(); wg.Done() }()
			buf := make([]byte, 512)
			t0 := time.Now()
			_, _ = d.fs.img.ReadAt(buf, int64(b*bs))
			took[i] = time.Since(t0)
		}()
	}
	wg.Wait()
	sort.Slice(took, func(i, j int) bool { return took[i] < took[j] })
	return d.ctx.Err() == nil && took[len(took)/2] >= coldReadMin
}

// warmImage reads one block in every cache block the scan of blocks will
// touch, readAheadPages at a time (and within hostWarm), so a cold image
// fetches them side by side where the scan would fetch them one after
// another. The reads change no result: a failed one is the scan's own read
// to report.
func (d *deltaRun) warmImage(blocks []uint64, bs uint64) {
	var heads []uint64
	last := int64(-1)
	for _, b := range blocks {
		if r := int64(b * bs / imageWarmRegion); r != last {
			heads = append(heads, b)
			last = r
		}
	}
	if len(heads) < imageWarmMin {
		return
	}
	var wg sync.WaitGroup
	sem := make(chan struct{}, readAheadPages)
	for _, b := range heads {
		if d.ctx.Err() != nil {
			break
		}
		sem <- struct{}{}
		if !takeWarm(d.ctx) {
			<-sem
			break
		}
		wg.Add(1)
		go func() {
			defer func() { giveWarm(); <-sem; wg.Done() }()
			buf := make([]byte, 512)
			_, _ = d.fs.img.ReadAt(buf, int64(b*bs))
		}()
	}
	// An ended context stops the wait; a read still in flight finishes on
	// its own (ReadAt takes no context) and then frees its slot.
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
		Progressed(d.ctx)
	case <-d.ctx.Done():
	}
}

const (
	// direntBatch is how many dirty blocks direntOwners parses before it
	// reads their owners' ino pages ahead: few enough that those pages stay
	// in the ino page cache until each block is decided.
	direntBatch = 4 * readAheadPages
	// direntProgress: direntOwners reports progress once per this many
	// blocks decided.
	direntProgress = 256
)

// direntOwner adds to dirs the base path of the directory a block with these
// entries belongs to (see direntOwners).
// It returns the directory's inode, 0 when it found none.
func (d *deltaRun) direntOwner(live []DirEnt, dot uint32, old []DirEnt, dirs map[string]bool) (uint32, error) {
	if dot != 0 {
		if e, err := d.entryOf(dot); err != nil {
			return 0, err
		} else if e != nil && e.Type == TypeDir {
			rows, err := d.base.ByIno(d.ctx, uint64(dot))
			if err != nil {
				return 0, err
			}
			found := false
			for _, r := range rows {
				if r.Igen == e.Igen {
					dirs[r.Path] = true
					found = true
				}
			}
			if found {
				return dot, nil
			}
		}
	}
	owner, found, err := d.ownerFrom(live, dirs)
	if err != nil || found {
		return owner, err
	}
	owner, _, err = d.ownerFrom(old, dirs)
	return owner, err
}

// orphanFileIno is the superblock's s_orphan_file_inum, 0 when none.
func orphanFileIno(img ImageIO) uint32 {
	sb := make([]byte, 1024)
	if _, err := img.ReadAt(sb, 1024); err != nil || binary.LittleEndian.Uint16(sb[56:]) != 0xEF53 {
		return 0
	}
	return binary.LittleEndian.Uint32(sb[640:])
}

// hiddenInodes lists the inodes the superblock names for the fs's own use
// (journal, quota files, the orphan file mke2fs 1.47 makes by default): in
// use, never at a path.
func hiddenInodes(img ImageIO) (map[uint32]bool, error) {
	sb := make([]byte, 1024)
	if _, err := img.ReadAt(sb, 1024); err != nil {
		return nil, err
	}
	le := binary.LittleEndian
	out := map[uint32]bool{}
	if le.Uint16(sb[56:]) != 0xEF53 {
		return out, nil
	}
	// s_journal_inum, s_snapshot_inum, s_{usr,grp,prj}_quota_inum,
	// s_orphan_file_inum.
	for _, off := range []int{224, 384, 576, 580, 620, 640} {
		if ino := le.Uint32(sb[off:]); ino != 0 {
			out[ino] = true
		}
	}
	return out, nil
}

// ownerFrom adds the base parent of the first of des the base holds under
// that name, and returns that directory's base inode (0 when the base holds
// no row for it).
func (d *deltaRun) ownerFrom(des []DirEnt, dirs map[string]bool) (uint32, bool, error) {
	for _, de := range des {
		rows, err := d.base.ByIno(d.ctx, uint64(de.Ino))
		if err != nil {
			return 0, false, err
		}
		for _, r := range rows {
			if r.Path != "" && BaseOf(r.Path) == de.Name {
				p := ParentOf(r.Path)
				dirs[p] = true
				e, ok, err := d.base.Lookup(d.ctx, p)
				if err != nil || !ok || e.Ino > uint64(^uint32(0)) {
					return 0, true, err
				}
				return uint32(e.Ino), true, nil
			}
		}
	}
	return 0, false, nil
}

// parseDirBlock reads b as an ext4 linear directory block: its live entries
// (not "." or ".."), the inode "." names when it is a directory's first
// block, and the removed entries whose bytes still sit in the slack of the
// one before them. ok is false when the record lengths do not tile the block
// exactly, which is what a data block nearly always does.
func parseDirBlock(b []byte) (live []DirEnt, dot uint32, old []DirEnt, ok bool) {
	le := binary.LittleEndian
	n := len(b)
	for off := 0; off < n; {
		if off+8 > n {
			return nil, 0, nil, false
		}
		ino := le.Uint32(b[off:])
		rec := int(le.Uint16(b[off+4:]))
		nl := int(b[off+6])
		if rec < 8 || rec%4 != 0 || off+rec > n || 8+nl > rec {
			return nil, 0, nil, false
		}
		name := string(b[off+8 : off+8+nl])
		switch {
		case ino == 0:
		case name == ".":
			if off == 0 {
				dot = ino
			}
		case name == "..":
		case ValidName(name):
			live = append(live, DirEnt{Name: name, Ino: ino, FT: b[off+7]})
		}
		// Removed entries: a delete adds a record's length to the one before
		// it and leaves its bytes in place.
		for s := off + (8+nl+3)&^3; s+8 <= off+rec; {
			sino := le.Uint32(b[s:])
			srec := int(le.Uint16(b[s+4:]))
			snl := int(b[s+6])
			if sino == 0 || snl == 0 || srec < 8+snl || srec%4 != 0 || s+8+snl > off+rec {
				break
			}
			if sname := string(b[s+8 : s+8+snl]); ValidName(sname) {
				old = append(old, DirEnt{Name: sname, Ino: sino, FT: b[s+7]})
			}
			s += srec
		}
		off += rec
	}
	return live, dot, old, true
}

// inodesInBlocks maps dirty fs blocks that fall inside inode tables to the
// inode numbers they hold.
func inodesInBlocks(g Geometry, blocks []uint64) []uint32 {
	if g.InodeSize == 0 || g.BlockSize == 0 {
		return nil
	}
	type tbl struct {
		start uint64
		group uint32
	}
	tbls := make([]tbl, 0, len(g.ItableLoc))
	for gi, loc := range g.ItableLoc {
		if loc != 0 {
			tbls = append(tbls, tbl{loc, uint32(gi)})
		}
	}
	sort.Slice(tbls, func(i, j int) bool { return tbls[i].start < tbls[j].start })
	perBlock := g.BlockSize / g.InodeSize
	seen := map[uint32]bool{}
	var out []uint32
	for _, b := range blocks {
		i := sort.Search(len(tbls), func(i int) bool { return tbls[i].start > b }) - 1
		if i < 0 {
			continue
		}
		t := tbls[i]
		off := b - t.start
		if off >= uint64(g.ItableBlocks) {
			continue
		}
		first := t.group*g.InodesPerGroup + uint32(off)*perBlock + 1
		for k := uint32(0); k < perBlock; k++ {
			ino := first + k
			if ino > (t.group+1)*g.InodesPerGroup || seen[ino] {
				continue
			}
			seen[ino] = true
			out = append(out, ino)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return out
}

// FullIndex lists every entry of an image from the root, with the given vid.
// It builds the index of an image that has none (a canonical empty image, or
// a rebuild). It stops once ctx is done, reports progress (WithProgress)
// once per directory listed (it asks the store nothing), and charges its
// paths to ctx's hold (WithWalkHold).
func FullIndex(ctx context.Context, fs *Volfs, vid [16]byte) ([]EntryOp, error) {
	root, err := fs.Stat("")
	if err != nil {
		return nil, err
	}
	root.Vid = vid
	ops := []EntryOp{{Entry: root}}
	type item struct {
		path string
		ino  uint32
	}
	stack := []item{{"", uint32(root.Ino)}}
	seen := map[uint32]bool{uint32(root.Ino): true}
	paths := newPathBudget(ctx)
	// A hard-linked file's extent list is kept once and shared by its links:
	// each directory's IGETN decodes its own copy, and 65k links of a
	// 25k-extent file across directories were 39 GB of copies held at once.
	shared := map[uint64][]Extent{}
	for len(stack) > 0 {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		it := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		des, err := fs.ReadDir(it.ino)
		if err != nil {
			return nil, err
		}
		inos := make([]uint32, len(des))
		for i, d := range des {
			inos[i] = d.Ino
		}
		ents, err := fs.IGetN(inos)
		if err != nil {
			return nil, err
		}
		Progressed(ctx)
		for i, d := range des {
			e := ents[i]
			if e == nil {
				continue
			}
			p, ok, err := paths.Join(it.path, d.Name)
			if err != nil {
				return nil, err
			}
			if !ok {
				continue // too long for the index: neither it nor its subtree is built
			}
			e.Path, e.Vid = p, vid
			if len(e.Extents) > 0 {
				if x, ok := shared[e.Ino]; ok {
					e.Extents = x
				} else {
					if ManyLinksOrExtents(e) {
						shared[e.Ino] = e.Extents
					}
					if err := paths.HoldExtents(len(e.Extents)); err != nil {
						return nil, err
					}
				}
			}
			ops = append(ops, EntryOp{Entry: e})
			if e.Type == TypeDir && !seen[d.Ino] {
				seen[d.Ino] = true
				stack = append(stack, item{e.Path, d.Ino})
			}
		}
	}
	return ops, nil
}

// ErrIndexDiverged marks an index that does not describe its image.
var ErrIndexDiverged = errors.New("index_diverged")

// DiffFullIndex checks x against a full index of the same image (FullIndex
// ops). Vids are not compared: they record which commit wrote an entry,
// which a full walk cannot know. Paths keep is false for are left out of
// both sides. It returns an error wrapping ErrIndexDiverged that names the
// first differing path and how many differ.
func DiffFullIndex(ctx context.Context, x *Index, full []EntryOp, keep func(path string) bool) error {
	want := make([]*Entry, 0, len(full))
	for _, op := range full {
		if op.Entry != nil && (keep == nil || keep(op.Entry.Path)) {
			want = append(want, op.Entry)
		}
	}
	sortEntries(want)
	var first string
	n, i := 0, 0
	miss := func(p, why string) {
		if n == 0 {
			first = p + ": " + why
		}
		n++
	}
	err := x.Walk(ctx, "", func(e *Entry) bool {
		if keep != nil && !keep(e.Path) {
			return true
		}
		for i < len(want) && want[i].Path < e.Path {
			miss(want[i].Path, "missing from the index")
			i++
		}
		if i < len(want) && want[i].Path == e.Path {
			if !e.SameContent(want[i]) {
				miss(e.Path, "differs from the image")
			}
			i++
			return true
		}
		miss(e.Path, "not in the image")
		return true
	})
	if err != nil {
		return err
	}
	for ; i < len(want); i++ {
		miss(want[i].Path, "missing from the index")
	}
	if n > 0 {
		return fmt.Errorf("%w: %d paths, first %s", ErrIndexDiverged, n, first)
	}
	return nil
}

func sortEntries(es []*Entry) {
	sort.Slice(es, func(i, j int) bool { return es[i].Path < es[j].Path })
}
