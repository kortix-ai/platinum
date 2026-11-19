package volimg

import (
	"context"
	"fmt"
	"io"
	"math/rand"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"testing"
)

// A late index can delta from any indexed commit of the volume, not only
// its parent (vold's image diff): an older ancestor several commits back,
// or a newer commit than the one indexed (a reader's explicit jump indexed
// it first). BuildDelta's contract is the same for all of them: the base
// index of one image, and every 4 KiB block that differs between that image
// and the new one. This checks it holds for random pairs of a random
// history, ancestors and not, against a full walk of the new image.
//
// PT_INCIDX_SEEDS sets how many histories (default 200, 4 with -short).
func TestAncestorDeltaMatchesFull(t *testing.T) {
	seeds := 200
	if testing.Short() {
		seeds = 4
	}
	if v, err := strconv.Atoi(os.Getenv("PT_INCIDX_SEEDS")); err == nil && v > 0 {
		seeds = v
	}
	// Each history is its own image in its own directory, so they run side
	// by side: one after another, the eight big-directory histories of a
	// plain run took the package past its 18 minute budget. At most
	// ancestorSlots at once, and one big history at a time, bound the disk
	// (every commit's image is copied) and memory they hold together.
	slots := make(chan struct{}, ancestorSlots)
	bigSlot := make(chan struct{}, 1)
	for seed := int64(1); seed <= int64(seeds); seed++ {
		t.Run(fmt.Sprint(seed), func(t *testing.T) {
			t.Parallel()
			if ancestorBig(seed) {
				bigSlot <- struct{}{}
				defer func() { <-bigSlot }()
			}
			slots <- struct{}{}
			defer func() { <-slots }()
			ancestorDeltaRun(t, seed)
		})
	}
}

// ancestorSlots is how many histories of TestAncestorDeltaMatchesFull run
// at once.
const ancestorSlots = 4

// ancestorBig reports whether a seed's history has a directory past 1 MiB of
// entries: every 25th. Under the race detector each takes minutes, so only
// the first runs there; the plain run still covers all of them.
func ancestorBig(seed int64) bool {
	return seed%25 == 0 && (!raceEnabled || seed == 25)
}

// ancestorSnap is one commit of the history: its image, block sums and
// index.
type ancestorSnap struct {
	img  string
	sums []blockSum
	idx  *Index
}

func ancestorDeltaRun(t *testing.T, seed int64) {
	rng := rand.New(rand.NewSource(seed))
	big := ancestorBig(seed)
	var r *deltaRig
	if big {
		r = newDeltaRigSized(t, 256<<20, 120000)
	} else {
		r = newDeltaRigSized(t, 64<<20, 0)
	}
	dir := t.TempDir()
	var snaps []ancestorSnap
	save := func() {
		p := filepath.Join(dir, fmt.Sprintf("snap%d", len(snaps)))
		src, err := os.Open(r.img)
		r.must(err)
		dst, err := os.Create(p)
		r.must(err)
		_, err = io.Copy(dst, src)
		r.must(err)
		src.Close()
		r.must(dst.Close())
		snaps = append(snaps, ancestorSnap{img: p, sums: r.prev, idx: r.base})
	}
	save()
	ch := newChurn(r, rng)
	commits := 5 + rng.Intn(4)
	for c := 0; c < commits; c++ {
		r.commit(fmt.Sprintf("commit %d", c), func(fs *Volfs) {
			if big && c == 1 {
				ch.bigDir(fs, 70000)
			}
			ch.step(fs)
		})
		save()
	}
	// Every snapshot is checked as the new image at least once, from a
	// random other base, older or newer.
	for j := range snaps {
		for k := 0; k < 2; k++ {
			i := rng.Intn(len(snaps))
			if i == j {
				continue
			}
			checkAncestorDelta(t, r, snaps[i], snaps[j], fmt.Sprintf("seed %d: %d from %d", seed, j, i))
		}
	}
}

// checkAncestorDelta indexes image to from base from's index over the 4 KiB
// blocks that differ between the two images, and requires an index equal
// to a full walk of to.
func checkAncestorDelta(t *testing.T, r *deltaRig, from, to ancestorSnap, name string) {
	t.Helper()
	f, err := os.Open(to.img)
	r.must(err)
	defer f.Close()
	fs, err := StartVolfs(r.ctx, VolfsOptions{Helper: r.helper}, fileIO{f})
	r.must(err)
	defer fs.Kill()
	id := r.commitID()
	ops, _, err := BuildDelta(r.ctx, fs, from.idx, dirtyBlocks(from.sums, to.sums), id)
	if err != nil {
		t.Fatalf("%s: delta: %v", name, err)
	}
	x, err := WriteIndex(r.ctx, r.st, "org", from.idx, ops)
	r.must(err)
	full, err := FullIndex(context.Background(), fs, VidOf(id))
	r.must(err)
	if got, want := describeIndex(t, r.ctx, x), describeOps(full); got != want {
		t.Fatalf("%s: delta index differs from a full index\n--- delta:\n%s--- full:\n%s", name, got, want)
	}
	if err := DiffFullIndex(r.ctx, x, full, nil); err != nil {
		t.Fatalf("%s: %v", name, err)
	}
}

// churn makes random changes: creates (empty and with data), directories,
// symlinks and device nodes, deletes of files and trees, renames across
// directories, a replace that frees an inode for the next create, mode and
// owner changes, and second links.
type churn struct {
	r      *deltaRig
	rng    *rand.Rand
	files  map[string]bool
	dirs   map[string]bool
	big    []string // the big directory's files, kept apart (too many to pick from)
	n      int
	linked []string
}

func newChurn(r *deltaRig, rng *rand.Rand) *churn {
	return &churn{r: r, rng: rng, files: map[string]bool{}, dirs: map[string]bool{"": true}}
}

func (c *churn) pick(m map[string]bool) string {
	ks := make([]string, 0, len(m))
	for k := range m {
		ks = append(ks, k)
	}
	sort.Strings(ks)
	if len(ks) == 0 {
		return ""
	}
	return ks[c.rng.Intn(len(ks))]
}

func (c *churn) dropUnder(p string) {
	for _, m := range []map[string]bool{c.files, c.dirs} {
		for k := range m {
			if k != "" && IsUnder(k, p) {
				delete(m, k)
			}
		}
	}
}

func (c *churn) moveUnder(from, to string) {
	for _, m := range []map[string]bool{c.files, c.dirs} {
		var ks []string
		for k := range m {
			if k != "" && IsUnder(k, from) {
				ks = append(ks, k)
			}
		}
		for _, k := range ks {
			delete(m, k)
			m[to+k[len(from):]] = true
		}
	}
}

// bigDir makes a directory of n empty files: past 1 MiB of entries, its
// blocks span several image blocks.
func (c *churn) bigDir(fs *Volfs, n int) {
	mkdir(c.r, fs, "big")
	for i := 0; i < n; i++ {
		p := fmt.Sprintf("big/e%06d", i)
		mkfile(c.r, fs, p)
		c.big = append(c.big, p)
	}
}

func (c *churn) step(fs *Volfs) {
	r, rng := c.r, c.rng
	// debugfs refuses a link into a full directory: drop the ones it did
	// not make.
	for _, p := range c.linked {
		if _, err := fs.Stat(p); err != nil {
			delete(c.files, p)
		}
	}
	c.linked = nil
	// The big directory: some entries go, some move out.
	for k := 0; k < 50 && len(c.big) > 0; k++ {
		i := rng.Intn(len(c.big))
		p := c.big[i]
		c.big = append(c.big[:i], c.big[i+1:]...)
		if rng.Intn(2) == 0 {
			r.must(fs.Remove(p, false))
			continue
		}
		c.n++
		dst := Join(c.pick(c.dirs), fmt.Sprintf("moved%d", c.n))
		r.must(fs.Rename(p, dst))
		c.files[dst] = true
	}
	var links []string
	for k := 0; k < 3+rng.Intn(40); k++ {
		c.n++
		dir := c.pick(c.dirs)
		name := Join(dir, fmt.Sprintf("n%d", c.n))
		switch op := rng.Intn(14); {
		case op < 3:
			if rng.Intn(3) == 0 {
				mkdata(r, fs, name, uint64(1+rng.Intn(64)))
			} else {
				mkfile(r, fs, name)
			}
			c.files[name] = true
		case op < 5:
			mkdir(r, fs, name)
			c.dirs[name] = true
		case op < 6 && len(c.files) > 0:
			p := c.pick(c.files)
			r.must(fs.Remove(p, false))
			delete(c.files, p)
		case op < 7 && len(c.dirs) > 1:
			if p := c.pick(c.dirs); p != "" {
				r.must(fs.Remove(p, true))
				c.dropUnder(p)
			}
		case op < 9:
			var p string
			if rng.Intn(2) == 0 {
				p = c.pick(c.files)
			} else {
				p = c.pick(c.dirs)
			}
			if p == "" || IsUnder(dir, p) {
				break
			}
			r.must(fs.Rename(p, name))
			if c.files[p] {
				delete(c.files, p)
				c.files[name] = true
			} else {
				c.moveUnder(p, name)
			}
		case op < 10:
			// A replace, and a create that can take the freed inode.
			src, dst := c.pick(c.files), c.pick(c.files)
			if src == "" || src == dst {
				break
			}
			r.must(fs.Remove(dst, false))
			r.must(fs.Rename(src, dst))
			delete(c.files, src)
			mkfile(r, fs, name)
			c.files[name] = true
		case op < 11:
			if p := c.pick(c.files); p != "" {
				e, err := fs.Stat(p)
				r.must(err)
				if e.Type != TypeFile {
					break
				}
				a := AttrsOf(e)
				a.Mode = uint32(0o600 + rng.Intn(0o177))
				a.UID, a.GID = uint32(rng.Intn(3)), uint32(rng.Intn(3))
				_, err = fs.SetAttr(p, a, false, nil)
				r.must(err)
			}
		case op < 12:
			_, err := fs.Symlink(name, fmt.Sprintf("target-%d", rng.Intn(1000)), Attrs{Mode: 0o777})
			r.must(err)
			c.files[name] = true
		default:
			if p := c.pick(c.files); p != "" {
				links = append(links, p, name)
			}
		}
	}
	// Second links, through debugfs once the helper is closed.
	// Two names of one inode can both be linked again in one step: the
	// count goes up once per new link, from the inode's, not the name's.
	// An undercount frees the inode under a name that still points at it.
	var reqs []string
	seen := map[string]bool{}
	nlink := map[uint64]uint32{}
	for i := 0; i+1 < len(links); i += 2 {
		src, dst := links[i], links[i+1]
		if !c.files[src] || seen[src] || !c.dirs[ParentOf(dst)] {
			continue
		}
		e, err := fs.Stat(src)
		r.must(err)
		if e.Type != TypeFile {
			continue
		}
		seen[src] = true
		if _, ok := nlink[e.Ino]; !ok {
			nlink[e.Ino] = e.Nlink
		}
		nlink[e.Ino]++
		reqs = append(reqs, fmt.Sprintf("ln /%s /%s", src, dst), fmt.Sprintf("sif <%d> links_count %d", e.Ino, nlink[e.Ino]))
		c.files[dst] = true
		c.linked = append(c.linked, dst)
	}
	if len(reqs) > 0 {
		debugfs(r, reqs...)
	}
}
