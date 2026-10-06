package volimg

import (
	"context"
	"errors"
	"sort"
	"syscall"
)

// DeltaStats describes one index delta.
type DeltaStats struct {
	CandidateInodes int
	ChangedPaths    int
	DeletedPaths    int
	RescannedDirs   int
}

// BuildDelta turns the fs blocks a commit dirtied into index ops against the
// base index (contract 7.3 step 6). fs is a read-only helper over the new
// image; dirtyFSBlocks are 4 KiB fs block numbers written since the base.
//
// Changed inodes come from dirty inode-table blocks. A changed directory is
// rescanned against its base children, which finds creates, deletes, renames
// and hardlinks, since every dirent change rewrites its directory's inode.
// Every emitted entry carries vid = commitID. The ops go to WriteIndex.
func BuildDelta(ctx context.Context, fs *Volfs, base *Index, dirtyFSBlocks []uint64, commitID string) ([]EntryOp, DeltaStats, error) {
	var st DeltaStats
	vid := VidOf(commitID)
	geo, err := fs.Geometry()
	if err != nil {
		return nil, st, err
	}
	cands := inodesInBlocks(geo, dirtyFSBlocks)
	st.CandidateInodes = len(cands)
	if len(cands) == 0 {
		return nil, st, nil
	}
	ents, err := fs.IGetN(cands)
	if err != nil {
		return nil, st, err
	}
	now := make(map[uint32]*Entry, len(cands)) // nil: not allocated now
	for i, ino := range cands {
		now[ino] = ents[i]
	}

	d := &deltaRun{ctx: ctx, fs: fs, base: base, vid: vid, now: now, emitted: map[string]bool{}, paths: NewPathBudget()}

	// Directories that changed and still sit where the base had them.
	type dirAt struct {
		path string
		ino  uint32
	}
	var rescans []dirAt
	rescanned := map[uint32]bool{}
	for _, ino := range cands {
		e := now[ino]
		if e == nil || e.Type != TypeDir {
			continue
		}
		rows, err := base.ByIno(ctx, uint64(ino))
		if err != nil {
			return nil, st, err
		}
		for _, r := range rows {
			if r.Igen != e.Igen {
				continue
			}
			got, err := fs.Lookup(r.Path)
			if err != nil && !isNotFound(err) {
				return nil, st, err
			}
			if err == nil && got == ino {
				rescans = append(rescans, dirAt{r.Path, ino})
				rescanned[ino] = true
			}
		}
	}
	d.rescanned = rescanned
	sort.Slice(rescans, func(i, j int) bool { return rescans[i].path < rescans[j].path })
	for _, r := range rescans {
		if err := d.rescan(r.path, r.ino); err != nil {
			return nil, st, err
		}
		st.RescannedDirs++
	}

	// Changed non-dirs (and dirs) whose parent did not change: the dirent is
	// the same, only the inode moved on.
	for _, ino := range cands {
		rows, err := base.ByIno(ctx, uint64(ino))
		if err != nil {
			return nil, st, err
		}
		for _, r := range rows {
			if d.emitted[r.Path] || r.Path == "" && rescanned[ino] {
				continue
			}
			parent, ok, err := base.Lookup(ctx, ParentOf(r.Path))
			if err != nil {
				return nil, st, err
			}
			if r.Path != "" && ok && rescanned[uint32(parent.Ino)] {
				continue // the rescan decided this path
			}
			old, ok, err := base.Lookup(ctx, r.Path)
			if err != nil {
				return nil, st, err
			}
			if !ok {
				continue
			}
			cur := now[ino]
			if cur == nil || cur.Igen != r.Igen || cur.Type != old.Type {
				// The inode went away without its parent changing, which a
				// consistent fs never does; trust a lookup over the index.
				got, lerr := fs.Lookup(r.Path)
				if lerr == nil && got == ino && cur != nil {
					d.put(r.Path, cur)
					continue
				}
				if err := d.delTree(r.Path); err != nil {
					return nil, st, err
				}
				continue
			}
			if !cur.SameContent(old) {
				d.put(r.Path, cur)
			}
		}
	}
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
	ctx       context.Context
	fs        *Volfs
	base      *Index
	vid       [16]byte
	now       map[uint32]*Entry
	rescanned map[uint32]bool
	emitted   map[string]bool
	ops       []EntryOp
	paths     *PathBudget
}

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

// rescan compares dir's current dirents with its base children.
func (d *deltaRun) rescan(dir string, ino uint32) error {
	cur, err := d.fs.ReadDir(ino)
	if err != nil {
		return err
	}
	baseKids, err := d.base.Children(d.ctx, dir, "", 0)
	if err != nil {
		return err
	}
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
			d.put(dir, self)
		}
	}
	seen := make(map[string]bool, len(cur))
	var fresh []DirEnt
	for _, de := range cur {
		seen[de.Name] = true
		p, ok, err := d.paths.Join(dir, de.Name)
		if err != nil {
			return err
		}
		if !ok {
			continue // too long for the index, which never held it
		}
		old := byName[de.Name]
		e, known := d.now[de.Ino]
		if old != nil && uint64(de.Ino) == old.Ino && (!known || (e != nil && e.Igen == old.Igen)) {
			// Same dirent. The inode itself may still have changed.
			if known && e != nil && !e.SameContent(old) {
				d.put(p, e)
			}
			continue
		}
		if old != nil {
			// Replaced: whatever the base had below p is gone.
			if err := d.delTree(p); err != nil {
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
		if e.Type == TypeDir && !d.rescanned[de.Ino] {
			d.rescanned[de.Ino] = true // guards against dir cycles in a damaged image
			kids, err := d.fs.ReadDir(de.Ino)
			if err != nil {
				return err
			}
			if err := d.addNew(p, kids); err != nil {
				return err
			}
		}
	}
	return nil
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
// a rebuild).
func FullIndex(fs *Volfs, vid [16]byte) ([]EntryOp, error) {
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
	paths := NewPathBudget()
	for len(stack) > 0 {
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
			ops = append(ops, EntryOp{Entry: e})
			if e.Type == TypeDir && !seen[d.Ino] {
				seen[d.Ino] = true
				stack = append(stack, item{e.Path, d.Ino})
			}
		}
	}
	return ops, nil
}
