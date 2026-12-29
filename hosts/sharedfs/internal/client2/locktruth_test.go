package client2

import (
	"context"
	"fmt"
	"math/rand"
	"os"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// One file, two mounts with two programs each that lock and unlock two ranges
// of it in random order, on a real metadata service, over a network that
// loses, holds back and doubles single requests. Beside them: what each
// program was told.
//
//   - no two programs were told they hold what only one can;
//   - what a program was told it holds, the service holds for it;
//   - a program is refused only what another one holds, or what an earlier
//     request without an answer may have taken;
//   - when all have closed the file, the service holds nothing.

type netFault int

const (
	noFault      netFault = iota
	neverThere            // the request does not arrive
	noAnswer              // it is done, its answer is lost
	comesLate             // no answer; it arrives steps later
	comesTwice            // done and answered; a copy arrives steps later (not of a lock: only the client itself doubles one)
	resent                // like comesTwice, and the client knows that it sent it twice
	givenUp               // the caller is interrupted before it is done; it arrives steps later
	givenUpAfter          // the caller is interrupted once it is done
	netFaults
)

func (f netFault) String() string {
	return [...]string{"", "never there", "no answer", "comes late", "comes twice", "sent twice", "given up before", "given up after"}[f]
}

type lockStep struct {
	who     int    // program 0..3; its mount is who / 2
	do      string // read, write (lock), unlock, close, lease, settle (what its mount owes is sent)
	wait    bool
	cells   int // 1, 2, 3 = both
	at      int // the at-th request of the step (1 = first) has the fault
	fault   netFault
	arrives int // steps until a late one arrives
}

func (s lockStep) String() string {
	out := fmt.Sprintf("%d %s", s.who, s.do)
	if s.do == "read" || s.do == "write" || s.do == "unlock" {
		out += fmt.Sprintf(" %d", s.cells)
	}
	if s.wait {
		out += " wait"
	}
	if s.fault != noFault {
		out += fmt.Sprintf(" (request %d %v, +%d)", s.at, s.fault, s.arrives)
	}
	return out
}

type lateReq struct {
	c  *Client
	q  wire2.ReqL
	at int // before this step
}

type lockTruth struct {
	r    *Client // looks at the service
	w    [2]*Client
	dir  uint64
	runs int

	mu     sync.Mutex
	s      *lockStep // under way, of client w[s.who/2]
	i      int       // its number
	n      int       // its requests so far
	cancel func()
	late   []lateReq
}

func newLockTruth(t *testing.T, leases bool) *lockTruth {
	r, _, _ := realPair(t, nil)
	tr := &lockTruth{r: r}
	for i := range tr.w {
		c, err := New(Config{Metad: r.cfg.Metad, HTTP: r.cfg.HTTP, Vol: r.cfg.Vol, Cache: t.TempDir(), ID: fmt.Sprint("w", i), Mountpoint: "/x", NoLeases: !leases})
		if err != nil {
			t.Fatal(err)
		}
		c.testCallL = func(q wire2.ReqL, send func(wire2.ReqL) (*wire2.RespL, syscall.Errno)) (*wire2.RespL, syscall.Errno) {
			return tr.call(c, q, send)
		}
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(c.Close)
		c.locks.paying = true // what is owed goes out when a step says so
		tr.w[i] = c
	}
	return tr
}

func (tr *lockTruth) call(c *Client, q wire2.ReqL, send func(wire2.ReqL) (*wire2.RespL, syscall.Errno)) (*wire2.RespL, syscall.Errno) {
	switch q.Op {
	case wire2.OLock, wire2.OUnlock, wire2.OLockEnd:
	default:
		return send(q)
	}
	if q.LockTest {
		return send(q)
	}
	if q.ID == 0 {
		q.ID = c.k.nextID.Add(1)
	}
	q.LockWaitMs = 1
	tr.mu.Lock()
	var f netFault
	s := tr.s
	if s != nil && c == tr.w[s.who/2] {
		if tr.n++; tr.n == s.at {
			f = s.fault
		}
	}
	cancel := tr.cancel
	if f == comesTwice && q.Op == wire2.OLock {
		f = resent
	}
	switch f {
	case comesLate, comesTwice, resent, givenUp:
		l := q
		l.LockWait = false
		tr.late = append(tr.late, lateReq{c, l, tr.i + s.arrives})
	}
	tr.mu.Unlock()
	switch f {
	case neverThere, comesLate:
		return nil, syscall.ETIMEDOUT
	case noAnswer:
		send(q)
		return nil, syscall.ETIMEDOUT
	case givenUp:
		cancel()
		return nil, syscall.ETIMEDOUT
	case givenUpAfter:
		r, errno := send(q)
		cancel()
		return r, errno
	case resent:
		r, errno := send(q)
		if r != nil {
			r.Resent = true
		}
		return r, errno
	}
	return send(q)
}

// deliver runs the late requests due before step i.
func (tr *lockTruth) deliver(i int) {
	tr.mu.Lock()
	var now, rest []lateReq
	for _, l := range tr.late {
		if l.at <= i {
			now = append(now, l)
		} else {
			rest = append(rest, l)
		}
	}
	tr.late = rest
	tr.mu.Unlock()
	for _, l := range now {
		l.c.callLNow(l.q, time.Now().Add(5*time.Second))
	}
}

const lockCells = 2

func cellLock(cells int, typ uint32) *fuse.FileLock {
	l := &fuse.FileLock{Typ: typ, Start: 0, End: 99}
	switch cells {
	case 2:
		l.Start, l.End = 100, 199
	case 3:
		l.End = 199
	}
	return l
}

type lockProg struct {
	told  [lockCells]byte // 0, 'r', 'w'
	loose bool            // an answer did not come: the service may hold more for it
}

func (tr *lockTruth) run(steps []lockStep) (reqs []int, err error) {
	tr.runs++
	ino, errno := tr.r.LibCreateFile(tr.dir, fmt.Sprint("f", tr.runs), []byte("x"))
	if errno != 0 {
		return nil, errno
	}
	var p [4]lockProg
	owner := func(who int) uint64 { return uint64(10 + who) }
	key := func(who int) lockKey { return lockKey{ino, owner(who), "p"} }
	for _, c := range tr.w {
		if in, errno := c.getattr(ino, true); errno != 0 {
			return nil, errno
		} else {
			c.putInode(in)
			c.setParent(ino, tr.dir)
		}
	}
	tr.mu.Lock()
	tr.late = nil
	tr.mu.Unlock()
	for i, s := range append(steps, lockStep{do: "close"}, lockStep{who: 1, do: "close"}, lockStep{who: 2, do: "close"}, lockStep{who: 3, do: "close"}) {
		tr.deliver(i)
		c, me := tr.w[s.who/2], &p[s.who]
		ctx, cancel := context.WithCancel(context.Background())
		tr.mu.Lock()
		tr.s, tr.i, tr.n, tr.cancel = &s, i, 0, cancel
		tr.mu.Unlock()
		typ := map[string]uint32{"read": fRdlck, "write": fWrlck, "unlock": fUnlck}[s.do]
		var errno syscall.Errno
		switch s.do {
		case "close":
			c.dropLocks(ino, owner(s.who), "f", "p")
			*me = lockProg{}
		case "lease":
			c.requestLease(tr.dir, "test")
			c.awaitGrant(tr.dir)
		case "settle":
			c.pay(key(s.who))
		default:
			if s.wait && s.fault != givenUp && s.fault != givenUpAfter { // it would wait for good
				go func() { time.Sleep(3 * time.Millisecond); cancel() }()
			}
			errno = c.setlk(ctx, ino, owner(s.who), cellLock(s.cells, typ), 0, s.wait)
		}
		cancel()
		tr.mu.Lock()
		reqs = append(reqs, tr.n)
		tr.s = nil
		tr.mu.Unlock()
		if _, lost := c.lockState(key(s.who)); lost { // it is told so: every use of the lock fails
			*me = lockProg{loose: true}
			continue
		}
		mine := byte(0)
		switch s.do {
		case "read":
			mine = 'r'
		case "write":
			mine = 'w'
		case "close", "lease", "settle":
			continue
		}
		each := func(f func(x int)) {
			for x := range lockCells {
				if s.cells&(1<<x) != 0 {
					f(x)
				}
			}
		}
		switch errno {
		case 0:
			each(func(x int) { me.told[x] = mine })
			if mine == 0 && s.cells == 3 {
				me.loose = false
			}
		case syscall.EAGAIN, syscall.EINTR:
			why := s.fault != noFault || errno == syscall.EINTR
			for o := range p {
				why = why || p[o].loose || tr.owes(key(o), o/2)
				each(func(x int) {
					why = why || o != s.who && p[o].told[x] != 0 && (mine == 'w' || p[o].told[x] == 'w')
				})
			}
			if !why {
				return reqs, fmt.Errorf("step %d, %v: refused (%v), and nobody holds it", i+1, s, errno)
			}
		default:
			if s.fault == noFault && !me.loose {
				return reqs, fmt.Errorf("step %d, %v: %v although nothing failed", i+1, s, errno)
			}
			me.loose = true
			each(func(x int) { // a write lock it asked to turn into a read lock may be one
				if mine == 'r' && me.told[x] == 'w' {
					me.told[x] = 'r'
				}
			})
		}
		for x := range lockCells {
			for a := range p {
				for b := range a {
					if p[a].told[x] != 0 && p[b].told[x] != 0 && (p[a].told[x] == 'w' || p[b].told[x] == 'w') {
						return reqs, fmt.Errorf("step %d, %v: programs %d and %d were both told they hold range %d (%c, %c)", i+1, s, b, a, x+1, p[b].told[x], p[a].told[x])
					}
				}
			}
			for a := range p {
				if p[a].told[x] == 0 {
					continue
				}
				if _, lost := tr.w[a/2].lockState(key(a)); lost {
					p[a] = lockProg{loose: true}
					continue
				}
				l, err := tr.probe(ino, 1<<x)
				if err != nil {
					return reqs, err
				}
				if l == nil || p[a].told[x] == 'w' && (l.Owner != owner(a) || l.Type != wire2.LockWrite) {
					return reqs, fmt.Errorf("step %d, %v: program %d was told it holds range %d (%c), the service has %+v", i+1, s, a, x+1, p[a].told[x], l)
				}
			}
		}
	}
	// all is closed, and what was on its way arrives
	tr.deliver(1 << 30)
	for who := range p {
		if errno := tr.w[who/2].pay(key(who)); errno != 0 {
			return reqs, fmt.Errorf("what program %d owes cannot be settled: %v", who, errno)
		}
	}
	if l, err := tr.probe(ino, 3); err != nil || l != nil {
		return reqs, fmt.Errorf("in the end: all have closed the file, and the service still holds %+v (%v)", l, err)
	}
	return reqs, nil
}

func (tr *lockTruth) owes(k lockKey, mount int) bool {
	t := &tr.w[mount].locks
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.owed[k] != nil
}

// probe is a lock of somebody on the cells, as the service has it.
func (tr *lockTruth) probe(ino uint64, cells int) (*wire2.LockInfo, error) {
	lk := cellLock(cells, fWrlck)
	r, errno := tr.r.callL(wire2.ReqL{Req: wire2.Req{Op: wire2.OLock, Ino: ino}, LockKind: wire2.LockPosix, LockType: wire2.LockWrite,
		LockStart: int64(lk.Start), LockLen: int64(lk.End - lk.Start + 1), LockOwner: 99, LockTest: true})
	if errno != 0 {
		return nil, errno
	}
	return r.Lock, nil
}

func randomLockSteps(r *rand.Rand, n int, leases bool) []lockStep {
	var out []lockStep
	for range n {
		s := lockStep{who: r.Intn(4), cells: 1 + r.Intn(3), arrives: 1 + r.Intn(4)}
		switch k := r.Intn(20); {
		case k < 6:
			s.do = "read"
		case k < 12:
			s.do = "write"
		case k < 16:
			s.do = "unlock"
			if r.Intn(2) == 0 {
				s.cells = 3
			}
		case k < 18:
			s.do = "close"
		case k < 19 || !leases:
			s.do = "settle"
		default:
			s.do = "lease"
		}
		s.wait = (s.do == "read" || s.do == "write") && r.Intn(2) == 0
		if r.Intn(4) == 0 {
			s.at, s.fault = 1+r.Intn(2), netFault(1+r.Intn(int(netFaults)-1))
		}
		out = append(out, s)
	}
	return out
}

// fits: only a wait can be given up.
func (s lockStep) fits() bool { return s.wait || s.fault != givenUp && s.fault != givenUpAfter }

// lockFailure is what went wrong in err, without its numbers.
func lockFailure(err error) string {
	_, what, _ := strings.Cut(err.Error(), ": ")
	what, _, _ = strings.Cut(what, "&{")
	return strings.Map(func(r rune) rune {
		if r >= '0' && r <= '9' {
			return -1
		}
		return r
	}, what)
}

func (tr *lockTruth) report(steps []lockStep, err error) string {
	for again := true; again; {
		again = false
		for i := len(steps) - 1; i >= 0; i-- {
			less := append(append([]lockStep(nil), steps[:i]...), steps[i+1:]...)
			if _, e := tr.run(less); e != nil && lockFailure(e) == lockFailure(err) {
				steps, again = less, true
			}
		}
	}
	_, ferr := tr.run(steps)
	out := []string{fmt.Sprint(ferr)}
	for _, s := range steps {
		out = append(out, "    "+s.String())
	}
	return strings.Join(out, "\n") + fmt.Sprintf("\n  first seen as: %v", err)
}

func TestLocksOfTwoMountsAgainstTheTruth(t *testing.T) {
	seeds, first := 6, 1
	if v, err := strconv.Atoi(os.Getenv("SFS_TRUTH_SEEDS")); err == nil {
		seeds = v
	}
	if v, err := strconv.Atoi(os.Getenv("SFS_TRUTH_FIRST")); err == nil {
		first = v
	}
	for seed := first; seed < first+seeds; seed++ {
		leases := seed%4 == 0
		t.Run(fmt.Sprintf("%d, leases %v", seed, leases), func(t *testing.T) {
			tr := newLockTruth(t, leases)
			r := rand.New(rand.NewSource(int64(seed)))
			for range 40 {
				tr.dir = sharedMkdir(t, tr.r, 1, fmt.Sprint("d", tr.runs))
				for _, c := range tr.w {
					c.setParent(tr.dir, 1)
				}
				steps := randomLockSteps(r, 3+r.Intn(8), leases)
				for i := range steps {
					if !steps[i].fits() {
						steps[i].fault = noAnswer
					}
				}
				if _, err := tr.run(steps); err != nil {
					t.Fatal(tr.report(steps, err))
				}
			}
		})
	}
}

// What is owed goes out by itself, also while a new lock of the same key
// waits for it.
func TestOwedUnlockGoesOutByItself(t *testing.T) {
	a, b, _ := realPair(t, nil)
	ino, errno := a.LibCreateFile(1, "f", []byte("x"))
	if errno != 0 {
		t.Fatal(errno)
	}
	k := lockKey{ino, 1, "p"}
	for range 20 {
		if errno := a.setlk(bg, ino, 1, cellLock(3, fWrlck), 0, false); errno != 0 {
			t.Fatal(errno)
		}
		a.owe(k, unlockAll(k)) // as after a close whose unlock had no answer
		a.forgetLock(k, a.lockSeq())
		t0 := time.Now()
		if errno := a.setlk(bg, ino, 1, cellLock(1, fWrlck), 0, false); errno != 0 {
			t.Fatalf("a new lock beside what is owed: %v", errno)
		}
		a.owe(k, unlockAll(k))
		a.forgetLock(k, a.lockSeq())
		for errno = syscall.EAGAIN; errno == syscall.EAGAIN; {
			errno = b.setlk(bg, ino, 2, cellLock(3, fWrlck), 0, false)
		}
		if d := time.Since(t0); errno != 0 || d > 5*time.Second {
			t.Fatalf("another mount's lock: %v after %v", errno, d)
		}
		b.dropLocks(ino, 2, "p")
	}
}

// With a metad that does not know OLockEnd a lock request ends as its own
// answer says.
func TestLockWithAMetadBeforeLockEnd(t *testing.T) {
	r, _, _ := realPair(t, nil)
	c, err := New(Config{Metad: r.cfg.Metad, HTTP: r.cfg.HTTP, Vol: r.cfg.Vol, Cache: t.TempDir(), ID: "old", Mountpoint: "/x"})
	if err != nil {
		t.Fatal(err)
	}
	give := func() {}
	c.testCallL = func(q wire2.ReqL, send func(wire2.ReqL) (*wire2.RespL, syscall.Errno)) (*wire2.RespL, syscall.Errno) {
		switch q.Op {
		case wire2.OLockEnd:
			return &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EINVAL}}, syscall.EINVAL
		case wire2.OLock:
			give()
			a, errno := send(q)
			a.Resent = true
			return a, errno
		}
		return send(q)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	ino, errno := c.LibCreateFile(1, "f", []byte("x"))
	if errno != 0 {
		t.Fatal(errno)
	}
	if errno := c.setlk(bg, ino, 1, cellLock(1, fWrlck), 0, false); errno != 0 {
		t.Fatalf("a lock: %v", errno)
	}
	ctx, cancel := context.WithCancel(bg)
	give = cancel
	if errno := c.setlk(ctx, ino, 1, cellLock(2, fWrlck), 0, true); errno != 0 {
		t.Fatalf("a wait that is given up as the lock is granted: %v", errno)
	}
	give = func() {}
	if errno := r.setlk(bg, ino, 2, cellLock(2, fWrlck), 0, false); errno != syscall.EAGAIN {
		t.Fatalf("another mount's lock beside it: %v", errno)
	}
	c.dropLocks(ino, 1, "p")
	if errno := r.setlk(bg, ino, 2, cellLock(3, fWrlck), 0, false); errno != 0 {
		t.Fatalf("another mount's lock after the close: %v", errno)
	}
}
