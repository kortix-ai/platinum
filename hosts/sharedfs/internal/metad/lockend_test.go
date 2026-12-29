package metad

import (
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// lockCaller plays the lock requests of one owner of client A straight into
// the volume, in the order the caller sends them (their ids) or in any other.
type lockCaller struct {
	t   *testing.T
	v   *Volume
	ino uint64
	id  uint64
}

func newLockCaller(t *testing.T) *lockCaller {
	e := newEnv(t, nil)
	a := e.dial("lv", "A", false, "")
	f := a.ok(create(root, "f")).Inode.Ino
	v, _, err := e.s.volume("lv", false)
	if err != nil {
		t.Fatal(err)
	}
	return &lockCaller{t: t, v: v, ino: f, id: 100}
}

func (c *lockCaller) next() uint64 { c.id++; return c.id }

func (c *lockCaller) lock(typ string) wire2.ReqL {
	q := lockReq(c.ino, wire2.LockPosix, typ, 0, 0, 1, false)
	q.ID = c.next()
	return q
}

func (c *lockCaller) unlock() wire2.ReqL {
	q := unlockReq(c.ino, wire2.LockPosix, 0, 0, 1)
	q.ID = c.next()
	return q
}

func (c *lockCaller) end(of wire2.ReqL, drop bool) wire2.ReqL {
	return wire2.ReqL{Req: wire2.Req{Op: wire2.OLockEnd, Ino: c.ino, ID: c.next()}, LockKind: wire2.LockPosix, LockOwner: 1, LockOf: of.ID, LockDrop: drop}
}

func (c *lockCaller) run(q wire2.ReqL) *wire2.RespL { return c.v.DoL("A", "ep", nil, &q) }

// held: what the file's row has, as "r" / "w" per entry.
func (c *lockCaller) held() string {
	r, err := c.v.srv.kv.Read(func(tx Tx) (any, error) { return must(tx.Get(c.v.k.lk(c.ino))), nil })
	if err != nil {
		c.t.Fatal(err)
	}
	out := ""
	for _, l := range decEnts(r.([]byte)) {
		out += l.Type
	}
	return out
}

// A lock request declared over is over: what it took is reported, or
// released, and a copy of it that comes later takes nothing.
func TestLockEndIsFinal(t *testing.T) {
	c := newLockCaller(t)
	l := c.lock("w")
	if r := c.run(l); r.Errno != 0 {
		t.Fatalf("lock: %+v", r.Resp)
	}
	if r := c.run(c.end(l, false)); r.Errno != 0 || r.Lock == nil || r.LockGen == 0 || r.LockTTL == 0 || c.held() != "w" {
		t.Fatalf("granted, and the end says %+v, held %q", r, c.held())
	}
	if r := c.run(c.end(l, true)); r.Errno != 0 || r.Lock == nil || c.held() != "" {
		t.Fatalf("end with drop: %+v, held %q", r, c.held())
	}
	if r := c.run(l); r.Errno != wire2.ETIMEDOUT || c.held() != "" {
		t.Fatalf("a late copy: %+v, held %q", r.Resp, c.held())
	}

	// one that waits for another holder, declared over meanwhile
	b := lockReq(c.ino, wire2.LockPosix, wire2.LockWrite, 0, 0, 1, false)
	b.ID = 7
	if r := c.v.DoL("B", "ep", nil, &b); r.Errno != 0 {
		t.Fatalf("other holder: %+v", r.Resp)
	}
	w := c.lock("w")
	w.LockWait = true
	got := make(chan *wire2.RespL, 1)
	go func() { got <- c.run(w) }()
	time.Sleep(50 * time.Millisecond)
	if r := c.run(c.end(w, false)); r.Errno != 0 || r.Lock != nil {
		t.Fatalf("not granted, and the end says %+v", r)
	}
	b = unlockReq(c.ino, wire2.LockPosix, 0, 0, 1)
	b.ID = 8
	c.v.DoL("B", "ep", nil, &b)
	if r := <-got; r.Errno != wire2.ETIMEDOUT || c.held() != "" {
		t.Fatalf("the waiting request: %+v, held %q", r.Resp, c.held())
	}
}

func TestLockIsNotGrantedAfterItsDeadline(t *testing.T) {
	c := newLockCaller(t)
	l := c.lock("w")
	l.Dl = time.Now().Add(-time.Millisecond).UnixNano()
	if r := c.run(l); r.Errno != wire2.ETIMEDOUT || c.held() != "" {
		t.Fatalf("%+v, held %q", r.Resp, c.held())
	}
}

// An entry of an older metad does not say which request took it: the end of a
// request of that owner does nothing, and says so.
func TestLockEndBesideAnUnnamedEntry(t *testing.T) {
	c := newLockCaller(t)
	l := c.lock("r")
	l.ID = 0
	if r := c.run(l); r.Errno != 0 {
		t.Fatal(r.Resp)
	}
	l.ID = c.next()
	if r := c.run(c.end(l, true)); r.Errno != wire2.EINVAL || c.held() != "r" {
		t.Fatalf("%+v, held %q", r.Resp, c.held())
	}
	if r := c.run(l); r.Errno != 0 {
		t.Fatalf("not over, and %+v", r.Resp)
	}
	if r := c.run(c.unlock()); r.Errno != 0 || c.held() != "" {
		t.Fatalf("unlock: %+v, held %q", r.Resp, c.held())
	}
}

// One owner locks, unlocks, locks again and unlocks. Of every request up to
// two late copies run, at every place; the first lock's own first run may be
// late too, or never come (its caller hears nothing, and declares it over).
// After each answer the file holds what the caller was told, and in the end
// nothing.
func TestLateCopiesOfLockRequests(t *testing.T) {
	c := newLockCaller(t)
	const steps = 5
	runs := 0
	play := func(first int, late [][2]int) error { // late: {step, before which step its copy runs}
		runs++
		var sent [steps]wire2.ReqL
		want := ""
		for i := range steps + 1 {
			if first == i && i > 0 {
				c.run(sent[0])
			}
			for _, l := range late {
				if l[1] == i {
					c.run(sent[l[0]])
				}
			}
			if got := c.held(); i > 1 && got != want {
				return fmt.Errorf("before step %d the file holds %q, its caller %q", i, got, want)
			}
			switch i {
			case 0: // a lock whose answer does not come
				sent[0] = c.lock("r")
				if first == 0 {
					c.run(sent[0])
				}
			case 1:
				sent[1] = c.end(sent[0], false)
				if r := c.run(sent[1]); r.Errno != 0 {
					return fmt.Errorf("end: %+v", r.Resp)
				} else if r.Lock != nil {
					want = "r"
				}
			case 2:
				sent[2] = c.unlock()
				if r := c.run(sent[2]); r.Errno != 0 {
					return fmt.Errorf("unlock: %+v", r.Resp)
				}
				want = ""
			case 3:
				sent[3] = c.lock("w")
				if r := c.run(sent[3]); r.Errno != 0 {
					return fmt.Errorf("second lock: %+v", r.Resp)
				}
				want = "w"
			case 4:
				sent[4] = c.end(sent[3], false) // its answer said it was sent again: no copy of it may come later
				if r := c.run(sent[4]); r.Errno != 0 || r.Lock == nil {
					return fmt.Errorf("end of the second lock: %+v", r)
				}
			}
		}
		return nil
	}
	var copies [][2]int
	for s := range steps {
		for at := s + 1; at <= steps; at++ {
			copies = append(copies, [2]int{s, at})
		}
	}
	for first := 0; first <= steps+1; first++ { // steps+1: never
		for i := range copies {
			for j := i; j < len(copies); j++ {
				if err := play(first, [][2]int{copies[i], copies[j]}); err != nil {
					t.Fatalf("first run before step %d, copies %v: %v", first, [][2]int{copies[i], copies[j]}, err)
				}
				c.run(c.unlock())
				if c.held() != "" {
					t.Fatalf("held %q after the last unlock", c.held())
				}
			}
		}
	}
	t.Logf("%d orders", runs)
}

// The mark of a request declared over is an idempotency record: it goes with
// those, and no other request reads it.
func TestLockEndMarkIsTrimmed(t *testing.T) {
	defer func(r time.Duration) { OpRetain = r }(OpRetain)
	OpRetain = 0
	c := newLockCaller(t)
	l := c.lock("w")
	c.run(c.end(l, false))
	marks := func() int {
		r, err := c.v.srv.kv.Read(func(tx Tx) (any, error) {
			v := must(tx.Get(c.v.k.op("A", "ep", l.ID)))
			if v == nil {
				return 0, nil
			}
			var p wire2.Resp
			return 1, json.Unmarshal(v[stampLen:], &p)
		})
		if err != nil {
			t.Fatal(err)
		}
		return r.(int)
	}
	if marks() != 1 {
		t.Fatal("no mark")
	}
	h, err := c.v.srv.kv.Read(func(tx Tx) (any, error) { return must(tx.Get(c.v.k.head())), nil })
	if err != nil {
		t.Fatal(err)
	}
	cut := append([]byte(nil), h.([]byte)...)
	for i := range cut {
		cut[i] = 0xff
	}
	if _, err := TrimOps(c.v.srv.kv, c.v.srv.cfg.Prefix, "lv", cut); err != nil || marks() != 0 {
		t.Fatalf("%v, %d marks left", err, marks())
	}
}
