package metad

import (
	"fmt"
	"math/rand"
	"sort"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// The primary-parent pointer ("pa", ino) of an inode must name a directory
// that has a live dentry of the inode, or be absent (0: unknown) when no
// name is known. A pointer to a removed name or removed directory is stale.

type ppDent struct {
	p    uint64
	name string
	ino  uint64
	typ  string
}

// ppState reads every live dentry and parent pointer straight from the KV.
func ppState(t *testing.T, e *tenv, vol string) (dents []ppDent, pas map[uint64]uint64) {
	t.Helper()
	v, _, err := e.s.volume(vol, false)
	if err != nil {
		t.Fatal(err)
	}
	pas = map[uint64]uint64{}
	_, err = v.srv.kv.Read(func(tx Tx) (any, error) {
		pre := cat(v.k.p, pack("d"))
		b, en := prefixRange(pre)
		for _, kv := range mustRange(tx.GetRange(b, en, 0)) {
			p, rest, err := decodeInt(kv.Key[len(pre):])
			if err != nil {
				continue
			}
			n, _, err := decodeStr(rest)
			if err != nil {
				continue
			}
			ino, typ, err := decDent(kv.Value)
			if err != nil {
				continue
			}
			dents = append(dents, ppDent{p, n, ino, typ})
		}
		pre = cat(v.k.p, pack("pa"))
		b, en = prefixRange(pre)
		for _, kv := range mustRange(tx.GetRange(b, en, 0)) {
			ino, _, err := decodeInt(kv.Key[len(pre):])
			if err != nil {
				continue
			}
			pas[ino] = uint64(leInt(kv.Value))
		}
		return nil, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return
}

// ppCheck returns a description of every pointer that names a parent with no
// live dentry of the inode.
func ppCheck(t *testing.T, e *tenv, vol string) []string {
	dents, pas := ppState(t, e, vol)
	live := map[[2]uint64]bool{}
	named := map[uint64]bool{}
	for _, d := range dents {
		live[[2]uint64{d.ino, d.p}] = true
		named[d.ino] = true
	}
	var bad []string
	for ino, p := range pas {
		if p == 0 {
			continue
		}
		if ino == root {
			continue
		}
		if !live[[2]uint64{ino, p}] {
			bad = append(bad, fmt.Sprintf("ino %d: pa=%d names no dentry of it (named=%v)", ino, p, named[ino]))
		}
	}
	sort.Strings(bad)
	return bad
}

// TestParentPtrStaleAfterUnlinkOfFirstName: the minimal sequence found by
// TestParentPtrRandom. F is created in A, linked into B, A/f is unlinked and
// A is removed: the pointer of F must not name A. A batch under a lease on B
// that changes F (setattr, publish, link) must be accepted: B has F's only
// name.
func TestParentPtrStaleAfterUnlinkOfFirstName(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("v", "A", false, "")
	w := c.ok(mkdir(root, "w")).Inode.Ino
	a := c.ok(mkdir(w, "a")).Inode.Ino
	b := c.ok(mkdir(w, "b")).Inode.Ino
	f := c.ok(create(a, "f")).Inode.Ino
	c.ok(wire2.Req{Op: wire2.OLink, Ino: f, Parent: b, Name: "g"})
	c.ok(wire2.Req{Op: wire2.OUnlink, Parent: a, Name: "f"})
	c.ok(wire2.Req{Op: wire2.ORmdir, Parent: w, Name: "a"})
	if bad := ppCheck(t, e, "v"); len(bad) > 0 {
		t.Fatalf("stale pointers: %v", bad)
	}
	gen := c.mustLease(w)
	nf := c.ok(wire2.Req{Op: wire2.OAllocInos}).First
	r := c.batch(w, gen,
		wire2.Req{Op: wire2.OSetattr, Ino: f, Set: wire2.SetMode, Mode: 0o600},
		wire2.Req{Op: wire2.OPublish, Ino: f, Size: 3, Data: []byte("two")},
		wire2.Req{Op: wire2.OLink, Ino: f, Parent: b, Name: "h"},
		wire2.Req{Op: wire2.OUnlink, Parent: b, Name: "g"},
		func() wire2.Req { x := create(b, "n"); x.NewIno = nf; return x }())
	if r.Errno != 0 {
		t.Fatalf("batch rejected: %d %s (failAt %d)", r.Errno, r.Detail, r.FailAt)
	}
	if bad := ppCheck(t, e, "v"); len(bad) > 0 {
		t.Fatalf("stale pointers after batch: %v", bad)
	}
}

// A file whose pointer is stale on a volume written before the fix (the row
// is forced stale here) must not make a batch fail: readers fall back to a
// correct lookup instead of rejecting.
func TestParentPtrReadersTolerateStale(t *testing.T) {
	for _, mode := range []string{"deaddir", "livedir"} {
		t.Run(mode, func(t *testing.T) {
			e := newEnv(t, nil)
			c := e.dial("v", "A", false, "")
			w := c.ok(mkdir(root, "w")).Inode.Ino
			b := c.ok(mkdir(w, "b")).Inode.Ino
			o := c.ok(mkdir(root, "outside")).Inode.Ino
			f := c.ok(create(b, "g")).Inode.Ino
			stale := o
			if mode == "deaddir" {
				stale = 99999
			}
			v, _, _ := e.s.volume("v", false)
			if _, _, _, err := v.srv.kv.Update(func(tx Tx) (any, error) {
				tx.Set(v.k.vcur(kPA, f), leBytes(int64(stale)))
				return nil, nil
			}); err != nil {
				t.Fatal(err)
			}
			gen := c.mustLease(w)
			r := c.batch(w, gen,
				wire2.Req{Op: wire2.OSetattr, Ino: f, Set: wire2.SetMode, Mode: 0o600},
				wire2.Req{Op: wire2.OLink, Ino: f, Parent: b, Name: "h"})
			if r.Errno != 0 {
				t.Fatalf("batch rejected on a stale pointer: %d %s", r.Errno, r.Detail)
			}
			c.unlease(w, gen)
			if bad := ppCheck(t, e, "v"); len(bad) > 0 {
				t.Fatalf("pointer still stale: %v", bad)
			}
		})
	}
}

// TestParentPtrRandom: random create / link / rename (incl. over) / unlink /
// rmdir, in lease batches and as shared ops; after every step the invariant
// holds, and a batch is never rejected for a pointer that names no name.
func TestParentPtrRandom(t *testing.T) {
	seeds := 60
	if testing.Short() {
		seeds = 10
	}
	for s := 1; s <= seeds; s++ {
		if msg := ppRun(t, int64(s), 80); msg != "" {
			t.Fatalf("seed %d: %s", s, msg)
		}
	}
}

func ppRun(t *testing.T, seed int64, steps int) string {
	rng := rand.New(rand.NewSource(seed))
	e := newEnv(t, nil)
	c := e.dial("v", "A", false, "")
	w := c.ok(mkdir(root, "w")).Inode.Ino // the leased dir
	dirs := []uint64{w}
	for i := 0; i < 3; i++ {
		dirs = append(dirs, c.ok(mkdir(w, fmt.Sprintf("d%d", i))).Inode.Ino)
	}
	out := c.ok(mkdir(root, "out")).Inode.Ino
	dirs = append(dirs, out)
	var log []string
	next := 0
	fresh := func() string { next++; return fmt.Sprintf("n%d", next) }
	for step := 0; step < steps; step++ {
		dents, pas := ppState(t, e, "v")
		var files, subdirs []ppDent
		for _, d := range dents {
			if d.typ == "d" {
				subdirs = append(subdirs, d)
			} else {
				files = append(files, d)
			}
		}
		sort.Slice(files, func(i, j int) bool {
			return fmt.Sprint(files[i]) < fmt.Sprint(files[j])
		})
		pick := func(l []ppDent) (ppDent, bool) {
			if len(l) == 0 {
				return ppDent{}, false
			}
			return l[rng.Intn(len(l))], true
		}
		// only live dirs are parents (a batch op under a removed dir is a
		// different, legitimate rejection)
		alive := map[uint64]bool{w: true, out: true}
		for _, d := range subdirs {
			alive[d.ino] = true
		}
		var live []uint64
		for _, d := range dirs {
			if alive[d] && d != out {
				live = append(live, d)
			}
		}
		dir := func() uint64 {
			if alive[out] && rng.Intn(5) == 0 {
				return out
			}
			return live[rng.Intn(len(live))]
		}
		inW := func(d uint64) bool {
			for _, x := range dirs[:len(dirs)-1] {
				if x == d {
					return true
				}
			}
			return false
		}
		// one random op; inBatch limits parents to the leased subtree
		gen1 := func(inBatch bool) (wire2.Req, string) {
			d := dir
			if inBatch {
				d = func() uint64 { return live[rng.Intn(len(live))] }
			}
			switch rng.Intn(9) {
			case 0, 1:
				return create(d(), fresh()), "create"
			case 2:
				if f, ok := pick(files); ok {
					return wire2.Req{Op: wire2.OLink, Ino: f.ino, Parent: d(), Name: fresh()}, "link"
				}
			case 3, 4:
				if f, ok := pick(files); ok {
					if inBatch && !inW(f.p) {
						break
					}
					return wire2.Req{Op: wire2.OUnlink, Parent: f.p, Name: f.name}, "unlink"
				}
			case 5, 6:
				if f, ok := pick(files); ok {
					if inBatch && !inW(f.p) {
						break
					}
					r := wire2.Req{Op: wire2.ORename, Parent: f.p, Name: f.name, Parent2: d(), Name2: fresh()}
					if rng.Intn(2) == 0 { // rename over an existing name
						if g, ok := pick(files); ok {
							r.Parent2, r.Name2 = g.p, g.name
							if inBatch && !inW(g.p) {
								break
							}
						}
					}
					return r, "rename"
				}
			case 7:
				if sd, ok := pick(subdirs); ok && (!inBatch || inW(sd.p)) && sd.ino != w {
					return wire2.Req{Op: wire2.ORmdir, Parent: sd.p, Name: sd.name}, "rmdir"
				}
			case 8:
				if f, ok := pick(files); ok {
					if rng.Intn(2) == 0 {
						return wire2.Req{Op: wire2.OSetattr, Ino: f.ino, Set: wire2.SetMode, Mode: 0o600}, "setattr"
					}
					return wire2.Req{Op: wire2.OPublish, Ino: f.ino, Size: 1, Data: []byte("x")}, "publish"
				}
			}
			return create(d(), fresh()), "create"
		}
		_ = pas
		if rng.Intn(2) == 0 { // shared op
			r, nm := gen1(false)
			x := c.do(r)
			log = append(log, fmt.Sprintf("shared %s %+v -> %d", nm, r, x.Errno))
		} else { // lease batch of 1-4 ops on w
			gen := c.mustLease(w)
			var ops []wire2.Req
			var nms []string
			for n := 1 + rng.Intn(4); n > 0; n-- {
				r, nm := gen1(true)
				if r.Op == wire2.OCreate {
					r.NewIno = c.ok(wire2.Req{Op: wire2.OAllocInos}).First
				}
				ops = append(ops, r)
				nms = append(nms, nm)
			}
			br := c.batch(w, gen, ops...)
			log = append(log, fmt.Sprintf("batch %v -> %d %s", nms, br.Errno, br.Detail))
			if br.Errno == wire2.EINVAL && strings.Contains(br.Detail, "outside lease") {
				// by design only when a live name of the inode sits outside
				// the lease and the pointer names it
				op := ops[br.FailAt]
				rm := false
				for _, o := range ops {
					rm = rm || o.Op == wire2.ORmdir
				}
				if rm && op.Op != wire2.OSetattr && op.Op != wire2.OPublish && op.Op != wire2.OLink {
					c.unlease(w, gen) // an op under a dir removed earlier in this batch: expected
					continue
				}
				if op.Op != wire2.OSetattr && op.Op != wire2.OPublish && op.Op != wire2.OLink {
					return fmt.Sprintf("op %+v rejected: %s\n%s", op, br.Detail, strings.Join(log, "\n"))
				}
				p := pas[op.Ino]
				ok := false
				for _, d := range dents {
					if d.ino == op.Ino && d.p == p && !inW(p) {
						ok = true
					}
				}
				if !ok {
					return fmt.Sprintf("batch rejected on a pointer that names no live name: %+v pa=%d: %s\n%s", op, p, br.Detail, strings.Join(log, "\n"))
				}
			}
			c.unlease(w, gen)
		}
		if bad := ppCheck(t, e, "v"); len(bad) > 0 {
			return fmt.Sprintf("after step %d: %v\n%s", step, bad, strings.Join(log, "\n"))
		}
	}
	return ""
}
