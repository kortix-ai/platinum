package metad

import (
	"context"
	"fmt"
	"os"
	"sync"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// TestPgGroupParallel: the fns of one group run together and are accepted
// in order only when they read nothing an earlier one wrote. Eight clients
// race on the same names in one dir (creates, then renames onto shared
// targets, then unlinks): every name is won exactly once, the dir and the
// file count agree with the winners, and the log has one event per win.
func TestPgGroupParallel(t *testing.T) {
	if os.Getenv("SFS_PG") == "" || !pgGroup {
		t.Skip("needs SFS_PG (group mode)")
	}
	e := newEnv(t, nil)
	sub := e.dial("v", "S", true, "")
	a := e.dial("v", "A", false, "")
	d := a.ok(mkdir(root, "race")).Inode.Ino
	const nc, names = 8, 300
	cs := make([]*tc, nc)
	for i := range cs {
		cs[i] = e.dial("v", fmt.Sprintf("C%d", i), false, "")
	}
	files0 := a.ok(wire2.Req{Op: wire2.OStatfs}).Statfs.Files
	rr0 := pgTrips.reruns.Load()

	// every client sends every op at once; count wins per name
	race := func(mk func(i int) wire2.Req, okErr int) []int {
		wins := make([]int, names)
		var mu sync.Mutex
		var wg sync.WaitGroup
		for _, c := range cs {
			wg.Add(1)
			go func(c *tc) {
				defer wg.Done()
				ws := make([]func() *wire2.Resp, names)
				for i := range ws {
					ws[i] = c.send(mk(i))
				}
				for i, w := range ws {
					r := w()
					switch r.Errno {
					case 0:
						mu.Lock()
						wins[i]++
						mu.Unlock()
					case okErr:
					default:
						t.Errorf("%s %d: errno %d %s", mk(i).Op, i, r.Errno, r.Detail)
					}
				}
			}(c)
		}
		wg.Wait()
		return wins
	}
	check := func(what string, wins []int) {
		t.Helper()
		for i, w := range wins {
			if w != 1 {
				t.Fatalf("%s %d: %d winners", what, i, w)
			}
		}
	}
	list := func() map[string]uint64 {
		m := map[string]uint64{}
		cur := ""
		for {
			r := a.ok(wire2.Req{Op: wire2.OReaddir, Ino: d, Cursor: cur, Limit: 1000})
			for _, de := range r.Dirents {
				m[de.Name] = de.Ino
			}
			if cur = r.Cursor; cur == "" {
				return m
			}
		}
	}
	nm := func(p string, i int) string { return fmt.Sprintf("%s%03d", p, i) }

	check("create", race(func(i int) wire2.Req { return create(d, nm("n", i)) }, wire2.EEXIST))
	if m := list(); len(m) != names {
		t.Fatalf("after creates: %d entries", len(m))
	}
	if f := a.ok(wire2.Req{Op: wire2.OStatfs}).Statfs.Files; f != files0+names {
		t.Fatalf("files %d, want %d", f, files0+names)
	}
	before := list()
	check("rename", race(func(i int) wire2.Req {
		return wire2.Req{Op: wire2.ORename, Parent: d, Name: nm("n", i), Parent2: d, Name2: nm("m", i)}
	}, wire2.ENOENT))
	after := list()
	if len(after) != names {
		t.Fatalf("after renames: %d entries", len(after))
	}
	for i := 0; i < names; i++ {
		if after[nm("m", i)] != before[nm("n", i)] || after[nm("m", i)] == 0 {
			t.Fatalf("rename %d: ino %d, want %d", i, after[nm("m", i)], before[nm("n", i)])
		}
	}
	check("unlink", race(func(i int) wire2.Req {
		return wire2.Req{Op: wire2.OUnlink, Parent: d, Name: nm("m", i)}
	}, wire2.ENOENT))
	if m := list(); len(m) != 0 {
		t.Fatalf("after unlinks: %d entries", len(m))
	}
	if f := a.ok(wire2.Req{Op: wire2.OStatfs}).Statfs.Files; f != files0 {
		t.Fatalf("files %d, want %d", f, files0)
	}
	n := map[string]int{}
	for got := 0; got < 3*names; got++ {
		ev := sub.event("")
		if ev.Parent == d || ev.Parent2 == d {
			n[ev.Kind]++
		} else {
			got--
		}
	}
	if n[wire2.EvCreate] != names || n[wire2.EvRename] != names || n[wire2.EvUnlink] != names {
		t.Fatalf("events %v", n)
	}
	t.Logf("reruns %d", pgTrips.reruns.Load()-rr0)
}

// TestPgGroupBytes: with a write budget of one byte every group takes one
// fn and hands the rest back to the queue; the race above keeps its answers
// (every name won once, the file count and the events right).
func TestPgGroupBytes(t *testing.T) {
	if os.Getenv("SFS_PG") == "" || !pgGroup {
		t.Skip("needs SFS_PG (group mode)")
	}
	old := pgsGroupBytes
	pgsGroupBytes = 1
	defer func() { pgsGroupBytes = old }()
	d0 := pgTrips.deferred.Load()
	TestPgGroupParallel(t)
	if pgTrips.deferred.Load() == d0 {
		t.Fatal("no fn was deferred to a later group")
	}
}

// TestPgGroupRMW: read-modify-write of one key by many concurrent Updates
// (they share groups and run together): none is lost; a range read sees
// the writes of the fns accepted before it.
func TestPgGroupRMW(t *testing.T) {
	if os.Getenv("SFS_PG") == "" || !pgGroup {
		t.Skip("needs SFS_PG (group mode)")
	}
	kv, prefix := testKV(t)
	k := newKeys(prefix, "v")
	ctr, lo, hi := k.inode(7), k.dirPrefix(9), k.dirPrefix(10)
	rr0 := pgTrips.reruns.Load()
	const n = 400
	var wg sync.WaitGroup
	counts := make([]int, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, _, _, err := kv.Update(func(tx Tx) (any, error) {
				v := leInt(must(tx.Get(ctr)))
				tx.Set(ctr, leBytes(v+1))
				// every fn adds one row in [lo, hi) and records how many it saw
				counts[i] = len(mustRange(tx.GetRange(lo, hi, 0)))
				tx.Set(cat(lo, pack(uint64(i))), []byte{1})
				return nil, nil
			})
			if err != nil {
				t.Error(err)
			}
		}(i)
	}
	wg.Wait()
	got, err := kv.Read(func(tx Tx) (any, error) { return leInt(must(tx.Get(ctr))), nil })
	if err != nil || got.(int64) != n {
		t.Fatalf("counter %v %v, want %d", got, err, n)
	}
	seen := map[int]bool{}
	for _, c := range counts {
		if seen[c] {
			t.Fatalf("two fns saw %d rows: they did not serialize", c)
		}
		seen[c] = true
	}
	if pgTrips.reruns.Load() == rr0 {
		t.Log("no group ran two fns together (no reruns)")
	}
	t.Logf("reruns %d", pgTrips.reruns.Load()-rr0)
}

// TestPgGroupRmdirVsCreate: an rmdir and a create inside that dir sent
// together (different admission keys, so they can share a group): either
// the create wins and the rmdir fails ENOTEMPTY, or the rmdir wins and the
// create fails ENOENT; never both.
func TestPgGroupRmdirVsCreate(t *testing.T) {
	if os.Getenv("SFS_PG") == "" || !pgGroup {
		t.Skip("needs SFS_PG (group mode)")
	}
	e := newEnv(t, nil)
	a := e.dial("v", "A", false, "")
	b := e.dial("v", "B", false, "")
	p := a.ok(mkdir(root, "p")).Inode.Ino
	const n = 300
	dirs := make([]uint64, n)
	for i := range dirs {
		dirs[i] = a.ok(mkdir(p, fmt.Sprintf("d%03d", i))).Inode.Ino
	}
	rms := make([]func() *wire2.Resp, n)
	crs := make([]func() *wire2.Resp, n)
	for i := range dirs {
		rms[i] = a.send(wire2.Req{Op: wire2.ORmdir, Parent: p, Name: fmt.Sprintf("d%03d", i)})
		crs[i] = b.send(create(dirs[i], "f"))
	}
	both := 0
	for i := range dirs {
		rm, cr := rms[i](), crs[i]()
		switch {
		case rm.Errno == 0 && cr.Errno == 0:
			both++
		case rm.Errno == 0 && cr.Errno == wire2.ENOENT, rm.Errno == wire2.ENOTEMPTY && cr.Errno == 0:
		default:
			t.Fatalf("%d: rmdir %d %s, create %d %s", i, rm.Errno, rm.Detail, cr.Errno, cr.Detail)
		}
	}
	if both > 0 {
		t.Fatalf("%d dirs removed with a file created in them", both)
	}
}

// TestPgModeGuard: a store records its stamp mode; a process in another
// mode refuses it.
func TestPgModeGuard(t *testing.T) {
	if os.Getenv("SFS_PG") == "" {
		t.Skip("needs SFS_PG")
	}
	kv, _ := testKV(t)
	pk := kv.(*pgKV)
	ctx := context.Background()
	if err := pgCheckMode(ctx, pk.pool); err != nil {
		t.Fatal(err)
	}
	var have []byte
	if err := pk.pool.QueryRow(ctx, `SELECT v FROM kv WHERE k = $1`, pgModeKey).Scan(&have); err != nil {
		t.Fatal(err)
	}
	saved := pgStampMode
	defer func() { pgStampMode = saved }()
	pgStampMode = "xid"
	if string(have) == "xid" {
		pgStampMode = "group"
	}
	if err := pgCheckMode(ctx, pk.pool); err == nil {
		t.Fatalf("store in mode %q served in mode %q", have, pgStampMode)
	}
}
