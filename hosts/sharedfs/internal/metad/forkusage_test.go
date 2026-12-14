package metad

import (
	"fmt"
	"math/rand"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func (e *tenv) usageOf(vol string) *Usage {
	e.t.Helper()
	u, err := e.s.Usage(vol, true)
	if err != nil {
		e.t.Fatal(err)
	}
	return u
}

func (e *tenv) headOf(vol string) []byte {
	e.t.Helper()
	v, _, err := e.s.volume(vol, false)
	if err != nil {
		e.t.Fatal(err)
	}
	h, err := v.head()
	if err != nil {
		e.t.Fatal(err)
	}
	return h
}

// A fork of an earlier point counts the files and bytes of that point, not
// the source's of today, whether the source grew or shrank since.
func TestForkAtPointCountsThatPoint(t *testing.T) {
	e := newEnv(t, nil)
	p := e.dial("hist", "P", false, "")
	a := p.ok(create(root, "a")).Inode.Ino
	pub(p, a, strings.Repeat("a", 1000))
	p.ok(mkdir(root, "d"))
	p.ok(wire2.Req{Op: wire2.OSetxattr, Ino: a, Name: "user.k", Data: []byte("12345")})
	early := stampHex(e.headOf("hist"))
	b := p.ok(create(root, "b")).Inode.Ino
	pub(p, b, strings.Repeat("b", 3000))
	full := stampHex(e.headOf("hist"))
	p.ok(wire2.Req{Op: wire2.OUnlink, Parent: root, Name: "a"})
	p.ok(wire2.Req{Op: wire2.OUnlink, Parent: root, Name: "b"})

	p.fork("k-early", early)
	p.fork("k-full", full)
	p.fork("k-head", "")
	xb := int64(len("user.k") + 5)
	for vol, want := range map[string][2]int64{"k-early": {2, 1000 + xb}, "k-full": {3, 4000 + xb}, "k-head": {1, 0}} {
		if u := e.usageOf(vol); u.Files != want[0] || u.Bytes != want[1] {
			t.Errorf("%s: %d files %d bytes, want %v", vol, u.Files, u.Bytes, want)
		}
	}
}

// A fork of a fork at a point before the middle one was made reads the
// source at a point no pin names: its files must outlive the source's GC.
func TestForkBelowForkPointSurvivesGC(t *testing.T) {
	e := newEnv(t, nil)
	p := e.dial("g0", "P", false, "")
	f := p.ok(create(root, "f")).Inode.Ino
	pub(p, f, "v1")
	old := stampHex(e.headOf("g0"))
	pub(p, f, "v2")
	p.fork("g1", "")
	pub(p, f, "v3")
	c1 := e.dial("g1", "C1", false, "")
	r := c1.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OFork, Name2: "g2"}, AtStamp: old})
	s := c1.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OSnapshot, Name: "early"}, SnapKind: wire2.SnapTag, AtStamp: old})
	if _, err := GC(e.kv, e.prefix, "g0", e.headOf("g0"), false); err != nil {
		t.Fatal(err)
	}
	if r.Errno == 0 {
		c2 := e.dial("g2", "C2", false, "")
		if in := c2.look(root, "f"); in == nil || string(in.Inline) != "v1" {
			t.Errorf("fork lost its file to the source's GC: %+v", in)
		}
	}
	if s.Errno == 0 {
		if in := e.dialAt("g1", "", "early").look(root, "f"); in == nil || string(in.Inline) != "v1" {
			t.Errorf("snapshot lost its file to the source's GC: %+v", in)
		}
	}
}

// A fork at a point before the volume was made would have no root.
func TestForkBeforeVolumeRefused(t *testing.T) {
	e := newEnv(t, nil)
	a := e.dial("first", "A", false, "")
	a.ok(create(root, "x"))
	old := stampHex(e.headOf("first"))
	b := e.dial("second", "B", false, "")
	b.ok(create(root, "y"))
	b.refused(wire2.ReqL{Req: wire2.Req{Op: wire2.OFork, Name2: "kid"}, AtStamp: old})
	b.refused(wire2.ReqL{Req: wire2.Req{Op: wire2.OSnapshot, Name: "s"}, AtStamp: old})
}

func (c *tc) refused(r wire2.ReqL) {
	c.t.Helper()
	if x := c.doL(r); x.Errno != wire2.EINVAL || x.Detail == "" {
		c.t.Errorf("%s: errno %d %q, want a refusal", r.Op, x.Errno, x.Detail)
	}
}

// The chain is bounded, says where it is and refuses in words one can act on.
func TestForkDepthLimit(t *testing.T) {
	e := newEnv(t, nil)
	for i := 0; ; i++ {
		c := e.dial(fmt.Sprintf("d%d", i), fmt.Sprintf("C%d", i), false, "")
		u := e.usageOf(fmt.Sprintf("d%d", i))
		if u.Depth != i || u.MaxDepth != 7 || u.Fork != (i > 0) {
			t.Fatalf("depth %d: %+v", i, u)
		}
		r := c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OFork, Name2: fmt.Sprintf("d%d", i+1)}})
		if i == u.MaxDepth {
			if r.Errno != wire2.EINVAL || !strings.Contains(r.Detail, "at most 7 levels") {
				t.Fatalf("fork past the limit: %d %s", r.Errno, r.Detail)
			}
			return
		}
		if r.Errno != 0 {
			t.Fatalf("fork at depth %d: %d %s", i, r.Errno, r.Detail)
		}
	}
}

// What a fork shares with a live source is counted once, on the source.
func TestForkStoredCountsOnlyItsOwn(t *testing.T) {
	e := newEnv(t, nil)
	p := e.dial("src", "P", false, "")
	for i := 0; i < 4; i++ {
		f := p.ok(create(root, fmt.Sprintf("f%d", i))).Inode.Ino
		pub(p, f, strings.Repeat("x", 1000))
	}
	p.fork("kid", "")
	if u := e.usageOf("kid"); !u.StoredExact || u.Stored != 0 || u.Bytes != 4000 {
		t.Errorf("an unchanged fork: %+v, want stored 0 of 4000 bytes", u)
	}
}

// shaOf is the name and size of one made-up chunk: the scan reads names
// and sizes only.
func shaOf(n int) string { return fmt.Sprintf("%016x%048d", uint64(n+1)*0x9e3779b97f4a7c15, n) }

// model is what one volume holds, kept beside it.
type modelFile struct {
	ino    uint64
	inline string
	xattr  int64
}
type model map[string]modelFile

func (m model) clone() model {
	o := model{}
	for k, v := range m {
		o[k] = v
	}
	return o
}

func (m model) count() (files, bytes int64) {
	for _, f := range m {
		files++
		bytes += int64(len(f.inline)) + f.xattr
	}
	return
}

// recount walks the tree a client sees, the way a reader would.
func recount(c *tc) (files, nbytes int64) {
	for _, n := range c.names(root, 1000) {
		in := c.look(root, n)
		files++
		nbytes += in.Size
		r := c.ok(wire2.Req{Op: wire2.OGetxattrs, Ino: in.Ino})
		for _, x := range r.Xattrs {
			nbytes += int64(len(x.Name) + len(x.Value))
		}
	}
	return
}

// Random writes, deletes and attribute changes on a family of forks made at
// the head and at random earlier points, with the sources' history collected
// on the way: every volume's counters stay what a walk of its tree counts.
func TestForkCountersMatchRecount(t *testing.T) {
	defer func(n int) { scanPage = n }(scanPage)
	for seed := int64(1); seed <= 12; seed++ {
		scanPage = []int{1, 2, 3, 7, 1000}[seed%5]
		rng := rand.New(rand.NewSource(seed))
		e := newEnv(t, nil)
		type vol struct {
			name   string
			c      *tc
			m      model
			depth  int
			past   []string // stamps it can be forked at
			pastM  []model
			forked int
		}
		vols := []*vol{{name: "v0", c: e.dial("v0", "C0", false, ""), m: model{}}}
		for step := 0; step < 220; step++ {
			v := vols[rng.Intn(len(vols))]
			name := fmt.Sprintf("f%d", rng.Intn(12))
			f, ok := v.m[name]
			switch op := rng.Intn(10); {
			case op < 5:
				if !ok {
					f = modelFile{ino: v.c.ok(create(root, name)).Inode.Ino}
				}
				f.inline = strings.Repeat("z", rng.Intn(900))
				pub(v.c, f.ino, f.inline)
				v.m[name] = f
			case op < 7 && ok:
				v.c.ok(wire2.Req{Op: wire2.OUnlink, Parent: root, Name: name})
				delete(v.m, name)
			case op == 7 && ok:
				n := rng.Intn(40)
				v.c.ok(wire2.Req{Op: wire2.OSetxattr, Ino: f.ino, Name: "user.a", Data: make([]byte, n)})
				f.xattr = int64(len("user.a") + n)
				v.m[name] = f
			case op == 8:
				v.past, v.pastM = append(v.past, stampHex(e.headOf(v.name))), append(v.pastM, v.m.clone())
			case op == 9 && v.depth < maxForkDepth-1 && len(vols) < 14:
				kid := &vol{name: fmt.Sprintf("v%d", len(vols)), depth: v.depth + 1, m: v.m.clone()}
				at := ""
				if n := len(v.past); n > 0 && rng.Intn(3) > 0 {
					i := rng.Intn(n)
					at, kid.m = v.past[i], v.pastM[i].clone()
				}
				v.c.fork(kid.name, at)
				kid.c = e.dial(kid.name, "C"+kid.name, false, "")
				vols = append(vols, kid)
				if rng.Intn(3) == 0 { // the points before now are gone, what forks read is not
					if _, err := GC(e.kv, e.prefix, v.name, e.headOf(v.name), false); err != nil {
						t.Fatal(err)
					}
					v.past, v.pastM = nil, nil
				}
			}
		}
		for _, v := range vols {
			u := e.usageOf(v.name)
			rf, rb := recount(v.c)
			mf, mb := v.m.count()
			if rf != mf || rb != mb {
				t.Errorf("seed %d %s depth %d: the tree holds %d/%d, want %d/%d", seed, v.name, v.depth, rf, rb, mf, mb)
			}
			if u.Files != rf || u.Bytes != rb {
				t.Errorf("seed %d %s depth %d: counters %d files %d bytes, a recount %d and %d", seed, v.name, v.depth, u.Files, u.Bytes, rf, rb)
			}
		}
	}
}

// putChunks gives a file a list of chunks, all whole.
func putChunks(c *tc, ino uint64, ns ...int) {
	shas := make([]string, len(ns))
	for i, n := range ns {
		shas[i] = shaOf(n)
	}
	c.ok(wire2.Req{Op: wire2.OPublish, Ino: ino, Size: int64(len(ns)) * wire2.ChunkSize, Chunks: shas})
}

// Each chunk of a family is counted on one live volume: its source while
// that lives, then the oldest fork left.
func TestForkStoredFamilyCountsOnce(t *testing.T) {
	const C = int64(wire2.ChunkSize)
	setStored := func(d time.Duration) { storedEvery = d }
	defer setStored(storedEvery)
	setStored(0)
	defer func(d time.Duration) { payerTTL = d }(payerTTL)
	payerTTL = 0
	SetDropTimingForTest(time.Millisecond, time.Millisecond)
	defer SetDropTimingForTest(5*time.Second, time.Second)

	e := newEnv(t, nil)
	p := e.dial("src", "P", false, "")
	big := p.ok(create(root, "big")).Inode.Ino
	putChunks(p, big, 1, 2, 3, 4)
	p.fork("old", "")
	p.fork("young", "")
	want := func(when string, w map[string]int64) {
		t.Helper()
		for vol, n := range w {
			if u := e.usageOf(vol); !u.StoredExact || u.Stored != n*C {
				t.Errorf("%s: %s stores %d exact=%v, want %d chunks", when, vol, u.Stored, u.StoredExact, n)
			}
		}
	}
	want("just forked", map[string]int64{"src": 4, "old": 0, "young": 0})

	o := e.dial("old", "O", false, "")
	putChunks(o, big, 1, 2, 30, 4) // one chunk of four rewritten
	cp := o.ok(create(root, "copy")).Inode.Ino
	putChunks(o, cp, 1, 2, 3, 4, 30) // a copy of the source's file, one chunk its own
	want("one chunk written", map[string]int64{"src": 4, "old": 1, "young": 0})

	o.fork("grandkid", "")
	g := e.dial("grandkid", "G", false, "")
	putChunks(g, big, 1, 2, 30, 40)
	want("a fork of the fork", map[string]int64{"src": 4, "old": 1, "young": 0, "grandkid": 1})

	if r, err := e.s.Drop("src", 0); err != nil || r.State != DropRetired {
		t.Fatalf("drop src: %+v %v", r, err)
	}
	want("the source deleted", map[string]int64{"old": 5, "young": 0, "grandkid": 1})
	if r, err := e.s.Drop("old", 0); err != nil || r.State != DropRetired {
		t.Fatalf("drop old: %+v %v", r, err)
	}
	// young is now the oldest: it pays for the source's four chunks; what
	// only old wrote falls to its own oldest fork
	want("the older fork deleted", map[string]int64{"young": 4, "grandkid": 2})
	if r, err := e.s.Drop("young", 0); err != nil || r.State != DropDropped {
		t.Fatalf("drop young: %+v %v", r, err)
	}
	want("one fork left", map[string]int64{"grandkid": 6})
}

// Forks at the head and at earlier points, writes on both sides, history
// collection and deletes of sources with live forks, at random: every live
// volume keeps its tree, and the chunk collector is told every chunk of it.
func TestForkFamilySurvivesGCAndDeletes(t *testing.T) {
	SetDropTimingForTest(time.Millisecond, time.Millisecond)
	defer SetDropTimingForTest(5*time.Second, time.Second)
	for seed := int64(1); seed <= 15; seed++ {
		rng := rand.New(rand.NewSource(seed))
		e := newEnv(t, nil)
		type tree map[string][]int // file -> its chunks
		type vol struct {
			name  string
			c     *tc
			ino   map[string]uint64
			m     tree
			depth int
			past  []string
			pastM []tree
			dead  bool
		}
		clone := func(m tree) tree {
			o := tree{}
			for k, v := range m {
				o[k] = v
			}
			return o
		}
		vols := []*vol{{name: "v0", c: e.dial("v0", "C0", false, ""), m: tree{}}}
		next, drops := 0, 0
		live := func() (out []*vol) {
			for _, v := range vols {
				if !v.dead {
					out = append(out, v)
				}
			}
			return
		}
		for step := 0; step < 200; step++ {
			ls := live()
			v := ls[rng.Intn(len(ls))]
			name := fmt.Sprintf("f%d", rng.Intn(8))
			in := v.c.look(root, name)
			switch op := rng.Intn(20); {
			case op < 9:
				if in == nil {
					in = v.c.ok(create(root, name)).Inode
				}
				ns := append([]int(nil), v.m[name]...)
				if len(ns) == 0 || rng.Intn(2) == 0 {
					ns = append(ns, 0)
				}
				next++
				ns[rng.Intn(len(ns))] = next
				for i, n := range ns {
					if n == 0 {
						next++
						ns[i] = next
					}
				}
				putChunks(v.c, in.Ino, ns...)
				v.m[name] = ns
			case op < 12 && in != nil:
				v.c.ok(wire2.Req{Op: wire2.OUnlink, Parent: root, Name: name})
				delete(v.m, name)
			case op < 14:
				v.past, v.pastM = append(v.past, stampHex(e.headOf(v.name))), append(v.pastM, clone(v.m))
			case op < 17 && v.depth < maxForkDepth-1 && len(vols) < 16:
				kid := &vol{name: fmt.Sprintf("v%d", len(vols)), depth: v.depth + 1, m: clone(v.m)}
				at := ""
				if n := len(v.past); n > 0 && rng.Intn(2) == 0 {
					i := rng.Intn(n)
					at, kid.m = v.past[i], clone(v.pastM[i])
				}
				v.c.fork(kid.name, at)
				kid.c = e.dial(kid.name, "C"+kid.name, false, "")
				vols = append(vols, kid)
			case op < 19:
				if _, err := GC(e.kv, e.prefix, v.name, e.headOf(v.name), false); err != nil {
					t.Fatal(err)
				}
				v.past, v.pastM = nil, nil
			case len(ls) > 2:
				if _, err := e.s.Drop(v.name, 0); err != nil {
					t.Fatal(err)
				}
				v.dead, drops = true, drops+1
			}
		}
		reach := map[string]bool{}
		if _, err := ReachAll(e.kv, e.prefix, nil, func(sha string) { reach[sha] = true }); err != nil {
			t.Fatal(err)
		}
		if drops == 0 || len(vols) < 5 {
			t.Fatalf("seed %d: %d volumes, %d deleted: too few to prove anything", seed, len(vols), drops)
		}
		for _, v := range live() {
			if got := len(v.c.names(root, 1000)); got != len(v.m) {
				t.Errorf("seed %d %s: %d files, want %d", seed, v.name, got, len(v.m))
			}
			for name, ns := range v.m {
				in := v.c.look(root, name)
				if in == nil {
					t.Errorf("seed %d %s/%s is gone", seed, v.name, name)
					continue
				}
				got := v.c.ok(wire2.Req{Op: wire2.OGetChunks, Ino: in.Ino, Ver: in.Ver, Limit: 1000}).Chunks
				for i, n := range ns {
					if i >= len(got) || got[i] != shaOf(n) {
						t.Errorf("seed %d %s/%s chunk %d changed", seed, v.name, name, i)
					}
					if !reach[shaOf(n)] {
						t.Errorf("seed %d %s/%s chunk %d would be collected", seed, v.name, name, i)
					}
				}
			}
		}
	}
}

// Forks of a volume under concurrent writers, at the head and at a point
// just behind it: each is one instant of it, and counts what it holds.
func TestForkCountsUnderConcurrentWrites(t *testing.T) {
	e := newEnv(t, nil)
	p := e.dial("busy", "P", false, "")
	stop := make(chan struct{})
	var wg sync.WaitGroup
	for w := 0; w < 6; w++ {
		c := e.dial("busy", fmt.Sprintf("W%d", w), false, "")
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			for i := 0; ; i++ {
				select {
				case <-stop:
					return
				default:
				}
				name := fmt.Sprintf("w%d-%d", w, i%20)
				if i >= 20 && i%3 == 0 {
					c.do(wire2.Req{Op: wire2.OUnlink, Parent: root, Name: name})
				}
				if r := c.do(create(root, name)); r.Errno == 0 {
					c.do(wire2.Req{Op: wire2.OPublish, Ino: r.Inode.Ino, Size: int64(i % 300), Data: make([]byte, i%300)})
				}
			}
		}(w)
	}
	for i := 0; i < 60; i++ {
		at := ""
		if i%2 == 1 {
			at = stampHex(e.headOf("busy"))
			time.Sleep(2 * time.Millisecond)
		}
		kid := fmt.Sprintf("k%d", i)
		p.fork(kid, at)
		k := e.dial(kid, "K"+kid, false, "")
		rf, rb := recount(k)
		if u := e.usageOf(kid); u.Files != rf || u.Bytes != rb {
			t.Errorf("fork %d at %q: counters %d files %d bytes, a recount %d and %d", i, at, u.Files, u.Bytes, rf, rb)
		}
	}
	close(stop)
	wg.Wait()
}
