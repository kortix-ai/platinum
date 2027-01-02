package metad

import (
	"cmp"
	"fmt"
	"math"
	"slices"
	"strings"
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

// A request may have replaced what its owner held before it. Given up, the
// owner has that again, and nothing more.
func TestLockEndGivesBackWhatItReplaced(t *testing.T) {
	const r, w = wire2.LockRead, wire2.LockWrite
	at := func(typ string, start, n int64) wire2.LockSpan {
		return wire2.LockSpan{Type: typ, Start: start, Len: n}
	}
	for _, x := range []struct {
		name  string
		had   []wire2.LockSpan // the owner's before the request
		ask   wire2.LockSpan
		never bool            // the request itself did not run
		other *wire2.LockSpan // another client locks after the grant
		want  string
		short bool
	}{
		{name: "nothing before", ask: at(w, 0, 10), want: ""},
		{name: "elsewhere", had: []wire2.LockSpan{at(w, 0, 10)}, ask: at(w, 100, 10), want: "w[0,10)"},
		{name: "the same", had: []wire2.LockSpan{at(w, 0, 10)}, ask: at(w, 0, 10), want: "w[0,10)"},
		{name: "read to write", had: []wire2.LockSpan{at(r, 0, 10)}, ask: at(w, 0, 10), want: "r[0,10)"},
		{name: "write to read", had: []wire2.LockSpan{at(w, 0, 10)}, ask: at(r, 0, 10), want: "w[0,10)"},
		{name: "write to read, another reads there now", had: []wire2.LockSpan{at(w, 0, 10)}, ask: at(r, 0, 10),
			other: &wire2.LockSpan{Type: r, Start: 5, Len: 10}, want: "r[0,10)", short: true},
		{name: "write to read, another reads elsewhere", had: []wire2.LockSpan{at(w, 0, 10)}, ask: at(r, 0, 20),
			other: &wire2.LockSpan{Type: r, Start: 15, Len: 10}, want: "w[0,10)"},
		{name: "over the edge", had: []wire2.LockSpan{at(r, 0, 10)}, ask: at(w, 5, 10), want: "r[0,5) r[5,10)"},
		{name: "in the middle of two", had: []wire2.LockSpan{at(r, 0, 10), at(w, 20, 10)}, ask: at(w, 5, 20), want: "r[0,5) r[5,10) w[20,25) w[25,30)"},
		{name: "the whole file", had: []wire2.LockSpan{at(r, 7, 0)}, ask: at(w, 0, 0), want: "r[7,)"},
		{name: "never granted", had: []wire2.LockSpan{at(r, 0, 10)}, ask: at(w, 0, 20), never: true, want: "r[0,10)"},
	} {
		t.Run(x.name, func(t *testing.T) {
			c := newLockCaller(t)
			lock := func(l wire2.LockSpan) wire2.ReqL {
				q := c.lock(l.Type)
				q.LockStart, q.LockLen = l.Start, l.Len
				return q
			}
			for _, l := range x.had {
				if r := c.run(lock(l)); r.Errno != 0 {
					t.Fatal(r.Resp)
				}
			}
			q := lock(x.ask)
			if !x.never {
				if r := c.run(q); r.Errno != 0 {
					t.Fatal(r.Resp)
				}
			}
			if o := x.other; o != nil {
				b := lockReq(c.ino, wire2.LockPosix, o.Type, o.Start, o.Len, 9, false)
				b.ID = 7
				if r := c.v.DoL("B", "ep", nil, &b); r.Errno != 0 {
					t.Fatal(r.Resp)
				}
			}
			end := c.end(q, true)
			end.LockKeep = x.had
			res := c.run(end)
			if got := c.ranges("A"); res.Errno != 0 || (res.Lock != nil) == x.never || res.LockShort != x.short || got != x.want {
				t.Fatalf("errno %d, granted %v, short %v; the owner has %q, want %q", res.Errno, res.Lock != nil, res.LockShort, got, x.want)
			}
			if r := c.run(q); r.Errno != wire2.ETIMEDOUT || c.ranges("A") != x.want {
				t.Fatalf("a late copy: %+v, the owner has %q", r.Resp, c.ranges("A"))
			}
			if r := c.run(c.unlock()); r.Errno != 0 || c.ranges("A") != "" {
				t.Fatalf("unlock: %+v, the owner has %q", r.Resp, c.ranges("A"))
			}
		})
	}
}

// ranges: what cid has locked in the file, by start.
func (c *lockCaller) ranges(cid string) string {
	r, err := c.v.srv.kv.Read(func(tx Tx) (any, error) { return must(tx.Get(c.v.k.lk(c.ino))), nil })
	if err != nil {
		c.t.Fatal(err)
	}
	ls := slices.DeleteFunc(decEnts(r.([]byte)), func(l lockEnt) bool { return l.Cid != cid })
	slices.SortFunc(ls, func(a, b lockEnt) int { return cmp.Compare(a.Start, b.Start) })
	var out []string
	for _, l := range ls {
		if l.End == math.MaxInt64 {
			out = append(out, fmt.Sprintf("%s[%d,)", l.Type, l.Start))
		} else {
			out = append(out, fmt.Sprintf("%s[%d,%d)", l.Type, l.Start, l.End))
		}
	}
	return strings.Join(out, " ")
}

// The mark of a request declared over goes a little after its deadline, with a
// later one of the client or with TrimLocks, and is not made after that.
func TestLockEndMarkGoes(t *testing.T) {
	c := newLockCaller(t)
	marks := func() int {
		r, err := c.v.srv.kv.Read(func(tx Tx) (any, error) {
			b, e := prefixRange(c.v.k.lkePrefix("A", "ep"))
			return len(mustRange(tx.GetRange(b, e, 0))), nil
		})
		if err != nil {
			t.Fatal(err)
		}
		return r.(int)
	}
	end := func(dl time.Time) {
		t.Helper()
		q := c.end(c.lock("w"), true)
		q.LockDl = dl.UnixNano()
		if r := c.run(q); r.Errno != 0 {
			t.Fatal(r.Resp)
		}
	}
	now := time.Now()
	soon := now.Add(300*time.Millisecond - lockEndGrace)
	for range 5 {
		end(soon)
	}
	if n := marks(); n != 5 {
		t.Fatalf("%d marks of 5 requests", n)
	}
	if end(now.Add(-lockEndGrace)); marks() != 5 {
		t.Fatal("a mark for a request that is long past its deadline")
	}
	trim := func(at time.Time) {
		t.Helper()
		if _, err := TrimLocks(c.v.srv.kv, c.v.srv.cfg.Prefix, "lv", at.UnixNano()); err != nil {
			t.Fatal(err)
		}
	}
	if trim(now); marks() != 5 {
		t.Fatalf("%d marks left before their time", marks())
	}
	time.Sleep(350 * time.Millisecond)
	if end(now.Add(time.Minute)); marks() != 1 {
		t.Fatalf("%d marks, want only the new one", marks())
	}
	if trim(now.Add(time.Minute)); marks() != 1 {
		t.Fatal("the mark went before its time")
	}
	if trim(now.Add(2 * time.Minute)); marks() != 0 {
		t.Fatalf("%d marks left", marks())
	}
}
