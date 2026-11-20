package metad

import (
	"fmt"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func (c *tc) landOp(child, mode, onc string) *wire2.RespL {
	return c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OLand, Name2: child}, LandMode: mode, OnConflict: onc})
}

func kinds(cs []wire2.Conflict) string {
	var ks []string
	for _, c := range cs {
		ks = append(ks, c.Kind)
	}
	sort.Strings(ks)
	return strings.Join(ks, ",")
}

func TestLandDisjoint(t *testing.T) {
	e := newEnv(t, nil)
	p := e.dial("lp", "P", false, "")
	a := p.ok(create(root, "a")).Inode.Ino
	b := p.ok(create(root, "b")).Inode.Ino
	pub(p, a, "a0")
	pub(p, b, "b0")
	d := p.ok(mkdir(root, "dir")).Inode.Ino
	p.fork("lk", "")
	k := e.dial("lk", "K", false, "")
	pub(k, a, "a-from-kid")
	kc := create(d, "k1")
	kc.Data, kc.Size = []byte("new"), 3
	k.ok(kc)
	kd := k.ok(mkdir(root, "kdir")).Inode.Ino
	k.ok(create(kd, "deep"))
	// big chunked file in the child: chunk rows move with it
	data := []byte(strings.Repeat("c", 3000))
	putChunk(t, e.http, data)
	kf := k.ok(create(root, "chunky")).Inode.Ino
	k.ok(wire2.Req{Op: wire2.OPublish, Ino: kf, Size: int64(len(data)), Chunks: []string{shaHex(data)}})
	pub(p, b, "b-from-parent")
	p.ok(create(root, "p1"))
	sub := e.dial("lp", "S", true, "")

	ck := p.landOp("lk", wire2.LandCheck, "")
	if ck.Errno != 0 || len(ck.Conflicts) != 0 || ck.Land.ChildChanges == 0 {
		t.Fatalf("check %+v %+v", ck.Conflicts, ck.Land)
	}
	ap := p.landOp("lk", wire2.LandApply, "")
	if ap.Errno != 0 || ap.Land.Applied == 0 {
		t.Fatalf("apply %d %s %+v", ap.Errno, ap.Detail, ap.Land)
	}
	if string(p.look(root, "a").Inline) != "a-from-kid" || string(p.look(root, "b").Inline) != "b-from-parent" {
		t.Fatal("merged data")
	}
	if string(p.look(d, "k1").Inline) != "new" || p.look(kd, "deep") == nil || p.look(root, "p1") == nil {
		t.Fatal("merged namespace")
	}
	gc := p.ok(wire2.Req{Op: wire2.OGetChunks, Ino: kf})
	if len(gc.Chunks) != 1 || gc.Chunks[0] != shaHex(data) {
		t.Fatalf("chunks after land %v", gc.Chunks)
	}
	got := map[string]bool{}
	for len(got) < 3 {
		ev := sub.event("")
		got[ev.Kind+":"+ev.Name] = true
		if got["create:k1"] && got["mkdir:kdir"] && got["create:chunky"] {
			break
		}
	}
	// parent usable afterwards (land leases released); statfs moved
	p.ok(create(root, "after"))
	if st := p.ok(wire2.Req{Op: wire2.OStatfs}); st.Statfs.Files < 8 {
		t.Fatalf("statfs after land %+v", st.Statfs)
	}
	// the parent's inode counter moved above the child's range
	if f := p.ok(wire2.Req{Op: wire2.OAllocInos}).First; f <= kd {
		t.Fatalf("parent counter %d below child range (%d)", f, kd)
	}
}

func TestLandConflictsAndPolicies(t *testing.T) {
	e := newEnv(t, nil)
	p := e.dial("cp", "P", false, "")
	a := p.ok(create(root, "a")).Inode.Ino
	f := p.ok(create(root, "f")).Inode.Ino
	r := p.ok(create(root, "r")).Inode.Ino
	d := p.ok(mkdir(root, "d")).Inode.Ino
	pub(p, a, "base")
	pub(p, f, "base")
	pub(p, r, "base")
	p.fork("ck", "")
	k := e.dial("ck", "K", false, "")
	// same inode edited differently
	pub(k, a, "kid")
	pub(p, a, "parent")
	// same new name on both sides
	k.ok(create(root, "x"))
	p.ok(create(root, "x"))
	// delete vs modify
	k.ok(wire2.Req{Op: wire2.OUnlink, Parent: root, Name: "f"})
	pub(p, f, "parent-edit")
	// dir delete vs change inside
	k.ok(wire2.Req{Op: wire2.ORmdir, Parent: root, Name: "d"})
	p.ok(create(d, "inside"))
	// rename on one side + edit on the other: clean
	k.ok(wire2.Req{Op: wire2.ORename, Parent: root, Name: "r", Parent2: root, Name2: "r-renamed"})
	pub(p, r, "edited")

	ck := p.landOp("ck", wire2.LandCheck, "")
	if got := kinds(ck.Conflicts); got != "dentry,dir-delete,inode,inode" {
		t.Fatalf("conflicts %s %+v", got, ck.Conflicts)
	}
	if ap := p.landOp("ck", wire2.LandApply, wire2.ConflictFail); ap.Errno != wire2.ESTALE {
		t.Fatalf("apply with conflicts: %+v", ap.Resp)
	}
	if string(p.look(root, "a").Inline) != "parent" {
		t.Fatal("failed land wrote something")
	}
	ap := p.landOp("ck", wire2.LandApply, wire2.ConflictParentWins)
	if ap.Errno != 0 {
		t.Fatalf("parent-wins: %d %s", ap.Errno, ap.Detail)
	}
	if string(p.look(root, "a").Inline) != "parent" || string(p.look(root, "f").Inline) != "parent-edit" {
		t.Fatal("parent-wins lost parent data")
	}
	if p.look(root, "r") != nil || string(p.look(root, "r-renamed").Inline) != "edited" {
		t.Fatal("rename+edit did not merge cleanly")
	}
	if p.look(root, "d") == nil || p.look(d, "inside") == nil {
		t.Fatal("parent-wins dropped a dir the parent filled")
	}
	// child-wins on a fresh fork
	p.fork("ck2", "")
	k2 := e.dial("ck2", "K2", false, "")
	pub(k2, a, "kid2")
	pub(p, a, "parent2")
	if ap := p.landOp("ck2", wire2.LandApply, wire2.ConflictChildWins); ap.Errno != 0 || len(ap.Conflicts) != 1 {
		t.Fatalf("child-wins %+v", ap)
	}
	if string(p.look(root, "a").Inline) != "kid2" {
		t.Fatal("child-wins")
	}
	if r := p.landOp("nope", wire2.LandCheck, ""); r.Errno != wire2.ENOENT {
		t.Fatal("land of unknown vol")
	}
}

func TestLand10kFiles(t *testing.T) {
	e := newEnv(t, nil)
	p := e.dial("tp", "P", false, "")
	p.ok(create(root, "seed"))
	p.fork("tk", "")
	k := e.dial("tk", "K", false, "")
	d := k.ok(mkdir(root, "many")).Inode.Ino
	gen := k.mustLease(d)
	first := k.ok(wire2.Req{Op: wire2.OAllocInos}).First
	var ops []wire2.Req
	n := 10000
	for i := 0; i < n; i++ {
		if i%wire2.InoRange == wire2.InoRange-1 {
			first = k.ok(wire2.Req{Op: wire2.OAllocInos}).First
		}
		c := create(d, fmt.Sprintf("f%05d", i))
		c.NewIno = first + uint64(i%wire2.InoRange)
		ops = append(ops, c)
		if len(ops) == 1000 {
			if r := k.batch(d, gen, ops...); r.Errno != 0 {
				t.Fatalf("batch %s", r.Detail)
			}
			ops = nil
		}
	}
	k.unlease(d, gen)
	t0 := time.Now()
	ap := p.landOp("tk", wire2.LandApply, "")
	el := time.Since(t0)
	if ap.Errno != 0 {
		t.Fatalf("land %d %s", ap.Errno, ap.Detail)
	}
	t.Logf("land of %d new files: %v (%d txns, %d changes)", n, el, ap.Land.Txns, ap.Land.ChildChanges)
	if got := len(p.names(d, 10000)); got != n {
		t.Fatalf("parent has %d", got)
	}
}

func lockReq(ino uint64, kind, typ string, start, ln int64, owner uint64, wait bool) wire2.ReqL {
	return wire2.ReqL{Req: wire2.Req{Op: wire2.OLock, Ino: ino}, LockKind: kind, LockType: typ, LockStart: start, LockLen: ln, LockOwner: owner, LockWait: wait}
}

func unlockReq(ino uint64, kind string, start, ln int64, owner uint64) wire2.ReqL {
	return wire2.ReqL{Req: wire2.Req{Op: wire2.OUnlock, Ino: ino}, LockKind: kind, LockStart: start, LockLen: ln, LockOwner: owner}
}

func TestFlockExclusiveAndTransfer(t *testing.T) {
	e := newEnv(t, nil)
	a := e.dial("lv", "A", false, "")
	b := e.dial("lv", "B", false, "")
	f := a.ok(create(root, "lockfile")).Inode.Ino
	if r := a.doL(lockReq(f, wire2.LockFlock, wire2.LockWrite, 0, 0, 1, false)); r.Errno != 0 {
		t.Fatal(r.Detail)
	}
	r := b.doL(lockReq(f, wire2.LockFlock, wire2.LockWrite, 0, 0, 1, false))
	if r.Errno != wire2.EAGAIN || r.Lock == nil || r.Lock.Cid != "A" {
		t.Fatalf("second flock %+v", r)
	}
	// flock and posix locks are independent
	if r := b.doL(lockReq(f, wire2.LockPosix, wire2.LockWrite, 0, 0, 7, false)); r.Errno != 0 {
		t.Fatalf("posix vs flock: %+v", r.Resp)
	}
	// blocking waiter gets it when the holder unlocks
	w := b.sendL(lockReq(f, wire2.LockFlock, wire2.LockWrite, 0, 0, 1, true))
	time.Sleep(100 * time.Millisecond)
	a.doL(unlockReq(f, wire2.LockFlock, 0, 0, 1))
	if r := w(); r.Errno != 0 {
		t.Fatalf("blocked flock %+v", r.Resp)
	}
	if r := a.doL(lockReq(f, wire2.LockFlock, wire2.LockRead, 0, 0, 1, false)); r.Errno != wire2.EAGAIN {
		t.Fatal("shared vs exclusive")
	}
}

func TestFcntlRanges(t *testing.T) {
	e := newEnv(t, nil)
	a := e.dial("lv", "A", false, "")
	b := e.dial("lv", "B", false, "")
	f := a.ok(create(root, "db")).Inode.Ino
	P, O := wire2.LockPosix, wire2.LockOFD
	ok := func(c *tc, r wire2.ReqL) {
		t.Helper()
		if x := c.doL(r); x.Errno != 0 {
			t.Fatalf("%+v: %d %s", r, x.Errno, x.Detail)
		}
	}
	busy := func(c *tc, r wire2.ReqL) {
		t.Helper()
		if x := c.doL(r); x.Errno != wire2.EAGAIN {
			t.Fatalf("%+v: want EAGAIN, got %d", r, x.Errno)
		}
	}
	ok(a, lockReq(f, P, "w", 0, 100, 1, false))
	ok(b, lockReq(f, P, "w", 100, 100, 1, false))
	busy(b, lockReq(f, P, "w", 50, 100, 1, false))
	busy(b, lockReq(f, O, "r", 99, 1, 2, false)) // OFD shares the posix space
	// shared reads coexist, a writer does not
	ok(a, lockReq(f, P, "r", 500, 100, 1, false))
	ok(b, lockReq(f, P, "r", 500, 100, 1, false))
	busy(a, lockReq(f, P, "w", 550, 0, 1, false))
	// same owner re-lock and partial unlock split the range
	a.doL(unlockReq(f, P, 40, 20, 1))
	ok(b, lockReq(f, P, "w", 40, 20, 3, false))
	busy(b, lockReq(f, P, "w", 30, 20, 3, false))
	// F_GETLK
	x := b.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OLock, Ino: f}, LockKind: P, LockType: "w", LockStart: 0, LockLen: 10, LockOwner: 3, LockTest: true})
	if x.Errno != 0 || x.Lock == nil || x.Lock.Cid != "A" || x.Lock.Start != 0 || x.Lock.Len != 40 {
		t.Fatalf("getlk %+v", x.Lock)
	}
	// same client, different owners conflict (two local processes)
	busy(a, lockReq(f, P, "w", 0, 10, 99, false))
}

func TestDeadLockHolderReleasedAtTTL(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.LeaseTTL = 1200 * time.Millisecond })
	a := e.dial("lv", "A", false, "")
	b := e.dial("lv", "B", false, "")
	f := a.ok(create(root, "x")).Inode.Ino
	a.doL(lockReq(f, wire2.LockPosix, "w", 0, 0, 1, false))
	// a live holder that renews keeps it
	g := e.dial("lv", "G", false, "")
	g2 := g.ok(create(root, "y")).Inode.Ino
	g.doL(lockReq(g2, wire2.LockFlock, "w", 0, 0, 1, false))
	stop := make(chan struct{})
	go func() {
		for {
			select {
			case <-stop:
				return
			case <-time.After(300 * time.Millisecond):
				g.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.ORenew}})
			}
		}
	}()
	defer close(stop)
	t0 := time.Now()
	r := b.doL(lockReq(f, wire2.LockPosix, "w", 0, 0, 1, true)) // A never renews
	el := time.Since(t0)
	if r.Errno != 0 || el < 800*time.Millisecond || el > 3*time.Second {
		t.Fatalf("dead holder: errno %d after %v", r.Errno, el)
	}
	if r := b.doL(lockReq(g2, wire2.LockFlock, "w", 0, 0, 1, false)); r.Errno != wire2.EAGAIN {
		t.Fatal("renewed lock was released")
	}
}

// One file's lock row is one value every lock op rewrites: an owner locking
// disjoint ranges cannot grow it past maxLockEnts (ENOLCK), and once it
// unlocks them, locks are granted again.
func TestLockRowIsBounded(t *testing.T) {
	e := newEnv(t, nil)
	a := e.dial("lv", "A", false, "")
	b := e.dial("lv", "B", false, "")
	f := a.ok(create(root, "x")).Inode.Ino
	P := wire2.LockPosix
	for i := 0; i < maxLockEnts; i++ {
		if r := a.doL(lockReq(f, P, "w", int64(2*i), 1, 1, false)); r.Errno != 0 {
			t.Fatalf("lock %d: errno %d %s", i, r.Errno, r.Detail)
		}
	}
	if r := a.doL(lockReq(f, P, "w", int64(2*maxLockEnts), 1, 1, false)); r.Errno != wire2.ENOLCK {
		t.Fatalf("lock past the bound: errno %d, want ENOLCK", r.Errno)
	}
	if r := b.doL(lockReq(f, P, "r", int64(2*maxLockEnts+10), 1, 7, false)); r.Errno != wire2.ENOLCK {
		t.Fatalf("another client's lock past the bound: errno %d, want ENOLCK", r.Errno)
	}
	// re-locking a range the owner holds does not add an entry
	if r := a.doL(lockReq(f, P, "r", 0, 1, 1, false)); r.Errno != 0 {
		t.Fatalf("re-lock of a held range: errno %d", r.Errno)
	}
	a.doL(unlockReq(f, P, 0, 0, 1))
	if r := b.doL(lockReq(f, P, "w", 0, 0, 7, false)); r.Errno != 0 {
		t.Fatalf("lock after the unlock: errno %d", r.Errno)
	}
}
