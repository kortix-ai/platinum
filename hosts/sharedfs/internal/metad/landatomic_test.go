package metad

import (
	"fmt"
	"math/rand"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// TestLandAtomicReaders: a randomized land (creates, deletes, renames and
// rewrites in one parent dir D, plus new files in a new dir) while readers
// list D in one read each and a writer keeps creating files in another
// parent dir. Every listing must equal D before the land or D after it
// (the land's flip is one transaction); every file read after the land has
// the child's content; the writer's creates all succeed (fenced, not lost).
// SFS_LANDSEED picks the seed (default: time).
func TestLandAtomicReaders(t *testing.T) {
	seed := time.Now().UnixNano()
	if s := os.Getenv("SFS_LANDSEED"); s != "" {
		seed, _ = strconv.ParseInt(s, 10, 64)
	}
	rounds := 3
	if testing.Short() {
		rounds = 1
	}
	for round := 0; round < rounds; round++ {
		landAtomicRound(t, seed+int64(round), round)
	}
}

func landAtomicRound(t *testing.T, seed int64, round int) {
	rng := rand.New(rand.NewSource(seed))
	t.Logf("seed %d", seed)
	e := newEnv(t, nil)
	vol := fmt.Sprintf("la%d", round)
	p := e.dial(vol, "P", false, "")
	d := p.ok(mkdir(root, "D")).Inode.Ino
	w := p.ok(mkdir(root, "W")).Inode.Ino
	nBase := 200 + rng.Intn(800)
	before := map[string]string{}
	inos := map[string]uint64{}
	gen := p.mustLease(d)
	var ops []wire2.Req
	a := p.ok(wire2.Req{Op: wire2.OAllocInos})
	for i := range nBase {
		n := fmt.Sprintf("b%05d", i)
		ino := a.First + uint64(i)
		ops = append(ops, wire2.Req{Op: wire2.OCreate, Parent: d, Name: n, Mode: 0o644, Excl: true, NewIno: ino, Data: []byte("base-" + n), Size: int64(len("base-" + n))})
		before[n], inos[n] = "base-"+n, ino
	}
	if r := p.batch(d, gen, ops...); r.Errno != 0 {
		t.Fatalf("base batch %d %s", r.Errno, r.Detail)
	}
	p.unlease(d, gen)
	child := vol + "-kid"
	p.fork(child, "")
	k := e.dial(child, "K", false, "")
	after := map[string]string{}
	for n, v := range before {
		after[n] = v
	}
	content := map[uint64]string{}
	kgen := k.mustLease(root)
	ops = nil
	ka := k.ok(wire2.Req{Op: wire2.OAllocInos})
	next := ka.First
	names := make([]string, 0, nBase)
	for n := range before {
		names = append(names, n)
	}
	sort.Strings(names)
	rng.Shuffle(len(names), func(i, j int) { names[i], names[j] = names[j], names[i] })
	used := 0
	take := func() string { used++; return names[used-1] }
	for i := 0; i < nBase/10; i++ { // deletes
		n := take()
		ops = append(ops, wire2.Req{Op: wire2.OUnlink, Parent: d, Name: n})
		delete(after, n)
	}
	for i := 0; i < nBase/10; i++ { // renames within D
		n := take()
		n2 := "r" + n
		ops = append(ops, wire2.Req{Op: wire2.ORename, Parent: d, Name: n, Parent2: d, Name2: n2})
		after[n2] = after[n]
		delete(after, n)
	}
	for i := 0; i < nBase/10; i++ { // rewrites
		n := take()
		s := "new-" + n
		ops = append(ops, wire2.Req{Op: wire2.OPublish, Ino: inos[n], Size: int64(len(s)), Data: []byte(s)})
		after[n] = s
	}
	nNew := 500 + rng.Intn(3000)
	for i := range nNew { // creates in D
		n := fmt.Sprintf("n%05d", i)
		s := "kid-" + n
		ops = append(ops, wire2.Req{Op: wire2.OCreate, Parent: d, Name: n, Mode: 0o644, Excl: true, NewIno: next, Data: []byte(s), Size: int64(len(s))})
		after[n], content[next] = s, s
		next++
	}
	nd := next
	next++
	ops = append(ops, wire2.Req{Op: wire2.OMkdir, Parent: root, Name: "K", Mode: 0o755, NewIno: nd})
	for i := range 200 {
		ops = append(ops, wire2.Req{Op: wire2.OCreate, Parent: nd, Name: fmt.Sprintf("k%03d", i), Mode: 0o644, Excl: true, NewIno: next})
		next++
	}
	for off := 0; off < len(ops); off += 1000 {
		if r := k.batch(root, kgen, ops[off:min(off+1000, len(ops))]...); r.Errno != 0 {
			t.Fatalf("child batch %d %s", r.Errno, r.Detail)
		}
	}
	k.unlease(root, kgen)

	key := func(m map[string]string) string {
		ns := make([]string, 0, len(m))
		for n := range m {
			ns = append(ns, n)
		}
		sort.Strings(ns)
		return strings.Join(ns, ",")
	}
	beforeKey, afterKey := key(before), key(after)
	var stop atomic.Bool
	var sawBefore, sawAfter, reads atomic.Int64
	var bad atomic.Value
	var wg sync.WaitGroup
	for r := range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			rc := e.dial(vol, fmt.Sprintf("R%d", r), false, "")
			for !stop.Load() {
				res := rc.do(wire2.Req{Op: wire2.OReaddir, Ino: d, Limit: 10000})
				if res.Errno != 0 || res.Cursor != "" {
					continue
				}
				m := map[string]string{}
				for _, de := range res.Dirents {
					m[de.Name] = ""
				}
				switch key(m) {
				case beforeKey:
					sawBefore.Add(1)
				case afterKey:
					sawAfter.Add(1)
				default:
					bad.Store(fmt.Sprintf("listing of %d names is neither before (%d) nor after (%d)", len(m), len(before), len(after)))
				}
				reads.Add(1)
			}
		}()
	}
	var wrote []string
	var wmu sync.Mutex
	wg.Add(1)
	go func() { // a concurrent parent writer in another dir
		defer wg.Done()
		wc := e.dial(vol, "PW", false, "")
		for i := 0; !stop.Load(); i++ {
			n := fmt.Sprintf("w%05d", i)
			r := wc.do(create(w, n))
			if r.Errno != 0 {
				bad.Store(fmt.Sprintf("parent writer create %s: %d %s", n, r.Errno, r.Detail))
				return
			}
			wmu.Lock()
			wrote = append(wrote, n)
			wmu.Unlock()
		}
	}()
	time.Sleep(50 * time.Millisecond)
	ap := p.landOp(child, wire2.LandApply, "")
	time.Sleep(50 * time.Millisecond)
	stop.Store(true)
	wg.Wait()
	if ap.Errno != 0 {
		t.Fatalf("apply %d %s", ap.Errno, ap.Detail)
	}
	if !ap.Land.Atomic {
		t.Fatalf("land of %d changes not atomic: %+v", ap.Land.ChildChanges, ap.Land)
	}
	if b := bad.Load(); b != nil {
		t.Fatal(b)
	}
	t.Logf("round %d: %d changes in %d txns; %d listings (%d before, %d after); writer %d creates", round,
		ap.Land.ChildChanges, ap.Land.Txns, reads.Load(), sawBefore.Load(), sawAfter.Load(), len(wrote))
	// final state: D = after, contents = the child's, W = the writer's
	got := map[string]string{}
	for _, n := range p.names(d, 5000) {
		got[n] = ""
	}
	if key(got) != afterKey {
		t.Fatalf("D after land: %d names, want %d", len(got), len(after))
	}
	for i, n := range names[:used] {
		if i%7 != 0 {
			continue
		}
		if want, ok := after[n]; ok {
			if in := p.look(d, n); in == nil || string(in.Inline) != want {
				t.Fatalf("%s: %+v want %q", n, in, want)
			}
		}
	}
	for i := 0; i < nNew; i += 37 {
		n := fmt.Sprintf("n%05d", i)
		if in := p.look(d, n); in == nil || string(in.Inline) != after[n] {
			t.Fatalf("%s: %+v", n, in)
		}
	}
	if len(p.names(nd, 1000)) != 200 {
		t.Fatal("new dir K not landed whole")
	}
	if ws := p.names(w, 5000); len(ws) != len(wrote) {
		t.Fatalf("writer dir has %d names, writer acked %d", len(ws), len(wrote))
	}
}

// TestLandMemo: an apply right after a dry run reuses its scan; a change in
// the child (or the parent) after the dry run makes the apply scan again,
// and that change lands.
func TestLandMemo(t *testing.T) {
	e := newEnv(t, nil)
	p := e.dial("lm", "P", false, "")
	p.fork("lm-kid", "")
	k := e.dial("lm-kid", "K", false, "")
	k.ok(create(root, "one"))
	h0 := landMemoHits.Load()
	if ck := p.landOp("lm-kid", wire2.LandCheck, ""); ck.Errno != 0 {
		t.Fatal(ck.Detail)
	}
	k.ok(create(root, "two")) // after the dry run
	if ap := p.landOp("lm-kid", wire2.LandApply, ""); ap.Errno != 0 || !ap.Land.Atomic {
		t.Fatalf("apply %d %s %+v", ap.Errno, ap.Detail, ap.Land)
	}
	if landMemoHits.Load() != h0 || p.look(root, "two") == nil {
		t.Fatal("apply reused a stale dry run")
	}
	p.fork("lm-kid2", "")
	k2 := e.dial("lm-kid2", "K2", false, "")
	k2.ok(create(root, "three"))
	p.landOp("lm-kid2", wire2.LandCheck, "")
	if ap := p.landOp("lm-kid2", wire2.LandApply, ""); ap.Errno != 0 {
		t.Fatal(ap.Detail)
	}
	if landMemoHits.Load() != h0+1 || p.look(root, "three") == nil {
		t.Fatalf("apply after an unchanged dry run: hits %d", landMemoHits.Load()-h0)
	}
}
