package metad

import (
	"crypto/sha256"
	"fmt"
	"math/rand"
	"os"
	"sort"
	"strconv"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Randomized sibling lands: N forks of one parent, each making random
// creates, writes, renames, hard links, unlinks, mkdirs, rmdirs and xattr
// sets in its own part of the tree (one dir of the parent's and one it
// creates, so no change is a real conflict), landed in random order. The
// parent must equal a model that applied every fork's changes to one tree,
// and two names share an inode in the parent exactly when they share a node
// in the model.

type srNode struct {
	hash string // lkTree's content hash
	xa   map[string]string
}

type srModel struct {
	nodes map[int]*srNode
	names map[string]int  // file path -> node
	dirs  map[string]bool // dir paths
	next  int
}

func (m *srModel) clone() *srModel {
	c := &srModel{nodes: m.nodes, names: map[string]int{}, dirs: map[string]bool{}, next: m.next}
	for k, v := range m.names {
		c.names[k] = v
	}
	for k := range m.dirs {
		c.dirs[k] = true
	}
	return c
}

func srHash(inline []byte, chunks []string) string {
	h := sha256.New()
	size := len(inline)
	if chunks != nil {
		for _, c := range chunks {
			h.Write([]byte(c))
		}
	} else {
		h.Write(inline)
	}
	return fmt.Sprintf("%d:%x", size, h.Sum(nil)[:8])
}

// srWalk: path -> ino for every name in c's tree.
func srWalk(t *testing.T, c *tc, dir uint64, prefix string, out map[string]uint64) {
	for _, n := range c.names(dir, 1000) {
		in := c.look(dir, n)
		out[prefix+n] = in.Ino
		if in.Type == "d" {
			srWalk(t, c, in.Ino, prefix+n+"/", out)
		}
	}
}

type srFork struct {
	name, tag string
	c         *tc
	m         *srModel // this fork's view (base + its changes)
	own       []string // the two dirs it owns
	sizes     map[int]int
}

func (f *srFork) files() []string {
	var out []string
	for p := range f.m.names {
		for _, o := range f.own {
			if strings.HasPrefix(p, o+"/") {
				out = append(out, p)
			}
		}
	}
	sort.Strings(out)
	return out
}

func (f *srFork) dirs() []string {
	var out []string
	for p := range f.m.dirs {
		for _, o := range f.own {
			if p == o || strings.HasPrefix(p, o+"/") {
				out = append(out, p)
			}
		}
	}
	sort.Strings(out)
	return out
}

func srSplit(p string) (string, string) {
	i := strings.LastIndex(p, "/")
	return p[:i], p[i+1:]
}

func (f *srFork) ino(t *testing.T, path string) uint64 {
	t.Helper()
	cur := uint64(root)
	for _, n := range strings.Split(path, "/") {
		in := f.c.look(cur, n)
		if in == nil {
			t.Fatalf("%s: %s not found", f.name, path)
		}
		cur = in.Ino
	}
	return cur
}

func (f *srFork) step(t *testing.T, e *tenv, rng *rand.Rand, i int) {
	t.Helper()
	fs, ds := f.files(), f.dirs()
	fresh := func() string { return fmt.Sprintf("%s-%d", f.tag, i) }
	switch op := rng.Intn(10); {
	case op < 3 || len(fs) == 0: // create, inline or chunked
		d := ds[rng.Intn(len(ds))]
		p := d + "/" + fresh()
		ino := f.c.ok(create(f.ino(t, d), fresh())).Inode.Ino
		node := &srNode{xa: map[string]string{}}
		if rng.Intn(2) == 0 {
			s := fmt.Sprintf("%s inline %d", f.tag, i)
			pub(f.c, ino, s)
			node.hash = srHash([]byte(s), nil)
		} else {
			data := []byte(strings.Repeat(fmt.Sprintf("%s-%d|", f.tag, i), 300))
			putChunk(t, e.http, data)
			f.c.ok(wire2.Req{Op: wire2.OPublish, Ino: ino, Size: int64(len(data)), Chunks: []string{shaHex(data)}})
			node.hash = fmt.Sprintf("%d:%s", len(data), srHash(nil, []string{shaHex(data)})[2:])
		}
		f.m.next++
		f.m.nodes[f.m.next] = node
		f.m.names[p] = f.m.next
	case op == 3: // rewrite
		p := fs[rng.Intn(len(fs))]
		s := fmt.Sprintf("%s rewrite %d", f.tag, i)
		pub(f.c, f.ino(t, p), s)
		f.m.nodes[f.m.names[p]].hash = srHash([]byte(s), nil)
	case op == 4: // rename to a fresh name or over another file
		p := fs[rng.Intn(len(fs))]
		to := ds[rng.Intn(len(ds))] + "/" + fresh()
		if rng.Intn(3) == 0 && len(fs) > 1 {
			if q := fs[rng.Intn(len(fs))]; f.m.names[q] != f.m.names[p] {
				to = q
			}
		}
		sd, sn := srSplit(p)
		td, tn := srSplit(to)
		f.c.ok(wire2.Req{Op: wire2.ORename, Parent: f.ino(t, sd), Name: sn, Parent2: f.ino(t, td), Name2: tn})
		f.m.names[to] = f.m.names[p]
		delete(f.m.names, p)
	case op == 5: // hard link
		p := fs[rng.Intn(len(fs))]
		d := ds[rng.Intn(len(ds))]
		f.c.ok(wire2.Req{Op: wire2.OLink, Ino: f.ino(t, p), Parent: f.ino(t, d), Name: fresh()})
		f.m.names[d+"/"+fresh()] = f.m.names[p]
	case op == 6: // unlink
		p := fs[rng.Intn(len(fs))]
		d, n := srSplit(p)
		f.c.ok(wire2.Req{Op: wire2.OUnlink, Parent: f.ino(t, d), Name: n})
		delete(f.m.names, p)
	case op == 7: // mkdir
		d := ds[rng.Intn(len(ds))]
		f.c.ok(mkdir(f.ino(t, d), fresh()))
		f.m.dirs[d+"/"+fresh()] = true
	case op == 8: // rmdir an empty dir that is not an owned top
		for _, d := range ds {
			if d == f.own[0] || d == f.own[1] {
				continue
			}
			empty := true
			for p := range f.m.names {
				if strings.HasPrefix(p, d+"/") {
					empty = false
				}
			}
			for q := range f.m.dirs {
				if strings.HasPrefix(q, d+"/") {
					empty = false
				}
			}
			if empty {
				pd, n := srSplit(d)
				f.c.ok(wire2.Req{Op: wire2.ORmdir, Parent: f.ino(t, pd), Name: n})
				delete(f.m.dirs, d)
				break
			}
		}
	default: // xattr
		p := fs[rng.Intn(len(fs))]
		k, v := "user.k"+strconv.Itoa(rng.Intn(3)), fmt.Sprintf("%s-%d", f.tag, i)
		f.c.ok(wire2.Req{Op: wire2.OSetxattr, Ino: f.ino(t, p), Name: k, Data: []byte(v)})
		f.m.nodes[f.m.names[p]].xa[k] = v
	}
}

// render: path -> the fields lkTree reports for files (type, hash, nlink,
// xattrs) and dirs (type).
func (m *srModel) render() map[string]lkEntry {
	nl := map[int]int{}
	for _, id := range m.names {
		nl[id]++
	}
	out := map[string]lkEntry{}
	for p, id := range m.names {
		n := m.nodes[id]
		var xs []string
		for k, v := range n.xa {
			xs = append(xs, k+"="+v)
		}
		sort.Strings(xs)
		out[p] = lkEntry{typ: "f", hash: n.hash, nlink: uint32(nl[id]), xattrs: strings.Join(xs, ",")}
	}
	for d := range m.dirs {
		out[d] = lkEntry{typ: "d"}
	}
	return out
}

func srRun(t *testing.T, seed int64) {
	rng := rand.New(rand.NewSource(seed))
	legacy := seed%2 == 1
	testLegacyFork = legacy
	defer func() { testLegacyFork = false }()
	e := newEnv(t, nil)
	p := e.dial("rp", "P", false, "")
	n := 2 + rng.Intn(3)
	m := &srModel{nodes: map[int]*srNode{}, names: map[string]int{}, dirs: map[string]bool{}}
	for k := range n {
		d := fmt.Sprintf("own%d", k)
		di := p.ok(mkdir(root, d)).Inode.Ino
		m.dirs[d] = true
		for j := range 3 {
			s := fmt.Sprintf("base %d %d", k, j)
			ino := p.ok(create(di, fmt.Sprintf("b%d", j))).Inode.Ino
			pub(p, ino, s)
			m.next++
			m.nodes[m.next] = &srNode{hash: srHash([]byte(s), nil), xa: map[string]string{}}
			m.names[fmt.Sprintf("%s/b%d", d, j)] = m.next
		}
	}
	forks := make([]*srFork, n)
	for k := range n {
		name := fmt.Sprintf("rk%d", k)
		p.fork(name, "")
		fm := m.clone()
		fm.nodes = map[int]*srNode{} // copy-on-fork of the node table
		for id, nd := range m.nodes {
			xa := map[string]string{}
			for a, b := range nd.xa {
				xa[a] = b
			}
			fm.nodes[id] = &srNode{hash: nd.hash, xa: xa}
		}
		fm.next = 1000 * (k + 1)
		f := &srFork{name: name, tag: fmt.Sprintf("K%d", k), c: e.dial(name, fmt.Sprintf("K%d", k), false, ""), m: fm}
		f.own = []string{fmt.Sprintf("own%d", k), fmt.Sprintf("new%d", k)}
		f.c.ok(mkdir(root, f.own[1]))
		fm.dirs[f.own[1]] = true
		forks[k] = f
	}
	steps := 20 + rng.Intn(20)
	for i := range steps {
		for _, f := range forks {
			f.step(t, e, rng, i)
		}
	}
	// the parent model: each fork's own dirs from that fork's model
	pm := m.clone()
	pm.nodes = map[int]*srNode{}
	for id, nd := range m.nodes {
		pm.nodes[id] = nd
	}
	for _, f := range forks {
		for p := range pm.names {
			for _, o := range f.own {
				if strings.HasPrefix(p, o+"/") {
					delete(pm.names, p)
				}
			}
		}
		for p, id := range f.m.names {
			for _, o := range f.own {
				if strings.HasPrefix(p, o+"/") {
					pm.names[p] = id
					pm.nodes[id] = f.m.nodes[id]
				}
			}
		}
		for d := range f.m.dirs {
			for _, o := range f.own {
				if d == o || strings.HasPrefix(d, o+"/") {
					pm.dirs[d] = true
				}
			}
		}
	}
	// each fork equals its own model before landing
	for _, f := range forks {
		if bad := sibDiff(treeOf(t, e, f.c), f.m.render()); len(bad) > 0 {
			t.Fatalf("seed %d fork %s vs its model:\n%s", seed, f.name, strings.Join(bad, "\n"))
		}
	}
	for _, k := range rng.Perm(n) {
		if r := p.landOp(forks[k].name, wire2.LandApply, ""); r.Errno != 0 {
			t.Fatalf("seed %d (legacy %v) land %s: %d %s %+v", seed, legacy, forks[k].name, r.Errno, r.Detail, r.Conflicts)
		}
	}
	if bad := sibDiff(treeOf(t, e, p), pm.render()); len(bad) > 0 {
		t.Fatalf("seed %d (legacy %v, %d forks) parent vs model:\n%s", seed, legacy, n, strings.Join(bad, "\n"))
	}
	inos := map[string]uint64{}
	srWalk(t, p, root, "", inos)
	byIno := map[uint64]int{}
	for path, ino := range inos {
		id, isFile := pm.names[path]
		if !isFile {
			id = -int(ino) // a directory: its own identity
		}
		if prev, ok := byIno[ino]; ok && prev != id {
			t.Fatalf("seed %d: ino %d names different model nodes (%s)", seed, ino, path)
		}
		byIno[ino] = id
	}
	seen := map[int]uint64{}
	for path, id := range pm.names {
		if prev, ok := seen[id]; ok && prev != inos[path] {
			t.Fatalf("seed %d: hard links of one node have inos %d and %d (%s)", seed, prev, inos[path], path)
		}
		seen[id] = inos[path]
	}
	if bad := ppCheck(t, e, "rp"); len(bad) > 0 {
		t.Fatalf("seed %d parent pointers:\n%s", seed, strings.Join(bad, "\n"))
	}
}

func TestSiblingLandsRandom(t *testing.T) {
	seeds := 200
	if testing.Short() {
		seeds = 20
	}
	if s := os.Getenv("SFS_SIB_SEEDS"); s != "" {
		seeds, _ = strconv.Atoi(s)
	}
	for seed := range int64(seeds) {
		t.Run(fmt.Sprint(seed), func(t *testing.T) { srRun(t, seed) })
	}
}
