package nodefs

import (
	"encoding/binary"
	"fmt"
	"hash/maphash"
	"math/rand/v2"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/nodefswire"
)

// The whole way of a lock, as a model that tries orders of events which a load
// does not hit: programs in two sandboxes add to two numbers of one file, each
// number under its own lock, and both numbers are in the same page.
//
// What the host decides comes from the code itself: lockCache (may the pages
// stay), noteBook (has a notification arrived, what to ask when), waitsForLock
// (who takes a place). The rest is told here in small steps, each of which can
// come between any two others:
//
//   - the service: the saved file, its locks, the lease of the directory;
//   - the volume client of each host: the version it knows, its unsaved bytes,
//     which it lays over the newest version when it saves them;
//   - the session: requests, kept answers, its connection, what goes with it;
//   - the guest: its page, the READ or WRITE that holds it, its notifications.
//
// After every read under a lock the number must be the one the last addition
// left. Nobody may be told that it has a lock which it has not, and what a program
// wrote under a lock is refused unless it still has it, or has it again with
// nothing changed (regain). And without a further failure everybody gets to the
// end.

const cells = 2

type rq uint8 // what a program's request is for

const (
	rNone rq = iota
	rLock
	rRead
	rWrite
	rUnlock
)

type place uint8 // where it is

const (
	atGuest   place = iota // sent, not with the host yet, or to be sent again
	atAway                 // a lock: to be taken when the guest is there (back)
	atService              // waits for the lock
	atGranted              // has it; the client is to get what was saved before
	atBarred               // the client has; may the guest's pages stay?
	atDrop                 // no: the notification is to go out
	atConfirm              // has it done its work?
	atAnswer               // the answer is made
	atKept                 // the answer is kept, for want of a connection
	atSent                 // the answer is on its way
	atWritten              // a WRITE is made; the others who keep the page are to be told
)

type pc uint8 // what a program does

const (
	pIdle  pc = iota // has no lock
	pRead            // has one, wants to read
	pWrite           // has read, wants to write
	pWrote           // has written
	pLeave           // unlocks
	pDead            // its handle is stale
)

type mProg struct {
	pc    pc
	cell  int8
	left  int8 // additions to go
	again bool // it adds a second time under the same lock
	v     int8

	r           rq
	at          place
	ok          bool        // the answer
	val         [cells]int8 // a READ's
	fd          uint8       // the host fd its lock is on
	asked, now  uint8       // leases (file.sole)
	conn, dn, n uint8       // sentNote
	placed      bool
	looked      bool // a WRITE: the agent has seen to the page
	told        bool // a lock: changedFile came since it was asked for
	lost        bool // its handle answers EIO
	undone      bool // a WRITE that was not at the host when its lock was let go
}

type mGuest struct {
	page  uint8 // noPage and so on
	val   [cells]int8
	fd    uint8 // which host fds the session has: another set after dormancy
	conn  uint8 // 0: none
	conns uint8
	notes [6]int8 // at the relay, in order: n drops the page; -q asks about the first q
	nn    int8
	reply uint8 // the kernel's answer to a question, on its way to the host

	sent, done, askedQ, askedOn uint8 // noteBook
	due                         bool  // its time to ask again has come

	lease uint8 // the lease of the directory it holds, 0: none
	sole  uint8 // lockCache
	used  int8  // places taken
	read  bool  // the agent sent a READ on since it passed the last answer to a WRITE on

	away    uint8 // its files have no host fd: 1 not let go, 2 to be taken back, 3 taken, the file not looked at
	asleep  bool  // until the guest is there
	changed bool  // the file, since its locks were let go
}

const (
	noPage   uint8 = iota
	filling        // locked: a READ brings it
	present        //
	writing        // locked and not usable: a WRITE of a part of it is out
	freeSoon = 100 // a lock whose host fd is being closed, + the host
)

type mClient struct {
	base  [cells]int8 // the version it knows
	ver   uint8
	own   [cells]int8 // its unsaved bytes
	dirty [cells]bool
}

type world struct {
	saved  [cells]int8
	ver    uint8
	lock   [cells]int8 // 0: free; program+1; freeSoon+host
	lease  int8        // host+1
	leases uint8       // how many a guest got so far
	want   [cells]int8 // the numbers as they are to be
	c      [2]mClient
	g      [2]mGuest
	p      [4]mProg

	cuts, naps, lates, moves uint8 // failures so far
}

// lockModel is what a run may do, and which part of the protocol is left out
// to see that the model finds out.
type lockModel struct {
	programs int  // 2: one in each guest; the third is in A, with the first
	oneHost  bool // both guests are on the same host
	alone    bool // guest B does nothing
	// The sandbox's agent passes the answer to a write on only when the page
	// holds what was written, or is gone. It looks only if it sent a READ on
	// since the last such answer, and waits for those that are still out. Not
	// part of these changes: see TestLockModelOwnWriteIsStillOpen.
	agent             bool
	tries             bool // locks are asked for without waiting (SETLK), again and again
	places            int8
	leases            uint8
	cuts, naps, lates uint8
	moves             uint8 // to another mount
	adds              int8
	twice             bool // two additions under one lock (TestLockModelOwnWriteIsStillOpen)
	sameCell          bool // every program adds to the first number
	randomCells       bool
	// A has the file open from before it came into its directory (oneHost): what
	// it writes ends no lease of B, and no notification finds B's file.
	oldName bool

	// what is left out
	noDrop, noConfirm   bool
	noCheck, noPublish  bool
	noPark, waitsPlaced bool
	onlyNow             bool // the lease at the grant alone counts
	untold, toldFirst   bool // changedFile is not called, or before the change
	onlyNoted           bool // it does not count for a lock that is asked for just then
	noRegain, noLook    bool // locks let go under a program are not taken back; the file is not looked at
}

func (m *lockModel) host(g int) int {
	if m.oneHost {
		return 0
	}
	return g
}

// runs: there is a program i. 0 and 1 are in guest A, 2 and 3 in guest B.
func (m *lockModel) runs(i int) bool {
	switch {
	case m.alone:
		return i < 2
	case m.programs == 2:
		return i%2 == 0
	}
	return i < m.programs
}

func (m *lockModel) first() world {
	var w world
	for i := range w.p {
		if !m.runs(i) {
			continue
		}
		w.p[i].left = m.adds
		w.p[i].again = m.twice
		if !m.sameCell {
			w.p[i].cell = int8(i % cells)
		}
	}
	for g := range w.g {
		w.g[g].conn, w.g[g].conns = 2, 2
	}
	return w
}

type wrong struct{ what string }

func fail(f string, a ...any) { panic(wrong{fmt.Sprintf(f, a...)}) }

func (g *mGuest) book() noteBook {
	b := noteBook{sent: uint64(g.sent), done: uint64(g.done), asked: uint64(g.askedQ), conn: uint64(g.askedOn), again: time.Unix(2, 0), wait: time.Second}
	if g.due {
		b.again = time.Unix(0, 0)
	}
	return b
}

func (g *mGuest) keep(b noteBook) {
	g.sent, g.done, g.askedQ, g.askedOn = uint8(b.sent), uint8(b.done), uint8(b.asked), uint8(b.conn)
	if b.asked == 0 {
		g.askedOn = 0
	}
}

func (g *mGuest) send(note int8) {
	if g.conn != 0 {
		g.notes[g.nn] = note
		g.nn++
	}
}

func (g *mGuest) cache() *lockCache { return &lockCache{sole: uint64(g.sole)} }

// under is what p's request goes by: lease, and told.
func (p *mProg) under(lease uint8) under {
	u := under{lease: uint64(lease), others: new(atomic.Uint64)}
	if p.told {
		u.others.Add(1)
	}
	return u
}

// changedFile: a program of guest gi has changed the file.
func (w *world) changedFile(m *lockModel, gi int) {
	g := &w.g[1-gi]
	l := g.cache()
	l.unkeep()
	g.sole = uint8(l.sole)
	for i := range w.p {
		if p := &w.p[i]; i/2 != gi && p.r == rLock && !m.onlyNoted {
			p.told = true
		}
	}
}

func (c *mClient) unsaved() bool { return c.dirty != [cells]bool{} }

func (c *mClient) view() [cells]int8 {
	v := c.base
	for i, d := range c.dirty {
		if d {
			v[i] = c.own[i]
		}
	}
	return v
}

func (w *world) adopt(c *mClient) { c.base, c.ver = w.saved, w.ver }

func (w *world) publish(c *mClient) {
	for i, d := range c.dirty {
		if d {
			w.saved[i] = c.own[i]
		}
	}
	w.ver++
	for g := range w.g {
		w.g[g].changed = w.g[g].away > 1
	}
	c.dirty = [cells]bool{}
	w.adopt(c)
}

func (p *mProg) holds() bool { return p.pc == pRead || p.pc == pWrite || p.pc == pWrote }

// keeps: a lock of p is let go under it. It knows that it has one, or is told so
// yet, and has not asked for its end at the host.
func (p *mProg) keeps() bool {
	return !p.lost && (p.holds() || p.pc == pLeave && p.r == rUnlock && p.at == atGuest || p.r == rLock && p.ok && p.at > atAnswer)
}

func (p *mProg) request(r rq) { p.r, p.at, p.ok = r, atGuest, false }

func (p *mProg) done() {
	*p = mProg{pc: p.pc, cell: p.cell, left: p.left, again: p.again, v: p.v, lost: p.lost}
}

// away is what regain_linux.go does with the locks of guest gi.
func (m *lockModel) away(w0 *world, gi int, name string, step func(bool, int, func(*world), string, ...any)) {
	g0, h := &w0.g[gi], m.host(gi)
	c0 := &w0.c[h]
	mayChange := w0.lease == 0 || w0.lease == int8(h)+1
	each := func(w *world, f func(i int, p *mProg)) {
		for i := gi * 2; i < gi*2+2; i++ {
			f(i, &w.p[i])
		}
	}
	switch g0.away {
	case 1:
		busy := c0.unsaved() && !mayChange
		each(w0, func(_ int, p *mProg) { busy = busy || p.r == rWrite && p.at == atWritten })
		if busy {
			return
		}
		step(false, gi, func(w *world) {
			if c := &w.c[h]; c.unsaved() {
				w.publish(c)
			}
			w.free(gi, 0)
			w.g[gi].away, w.g[gi].changed = 2, false
			each(w, func(_ int, p *mProg) {
				if p.r == rWrite && p.at == atGuest && !p.undone {
					p.undone = true
					w.want[p.cell]--
				}
			})
		}, "%s's locks are let go", name)
	case 2:
		if g0.asleep {
			return
		}
		free := mayChange
		each(w0, func(_ int, p *mProg) { free = free && (!p.keeps() || w0.lock[p.cell] == 0) })
		if free || m.noRegain {
			step(false, gi, func(w *world) {
				w.g[gi].away = 3
				each(w, func(i int, p *mProg) {
					if p.keeps() && !m.noRegain {
						w.lock[p.cell] = int8(i) + 1
					}
				})
			}, "%s's locks are taken back", name)
		}
		step(free, gi, func(w *world) { w.lose(gi) }, "%s's locks are not to be had", name) // surely, if they are not free
	case 3:
		if g0.asleep || !mayChange || c0.unsaved() && c0.ver < w0.ver {
			return
		}
		step(false, gi, func(w *world) {
			if c := &w.c[h]; !c.unsaved() {
				w.adopt(c)
			}
			g := &w.g[gi]
			if g.changed && !m.noLook && !m.noRegain {
				w.lose(gi)
				return
			}
			g.away, g.changed = 0, false
			each(w, func(_ int, p *mProg) {
				if p.r == rLock && p.keeps() {
					p.fd = g.fd
				}
			})
		}, "%s's file is looked at", name)
	}
}

// free: the locks of guest gi go.
func (w *world) free(gi int, to int8) {
	for c, l := range w.lock {
		if l == int8(gi*2)+1 || l == int8(gi*2)+2 {
			w.lock[c] = to
		}
	}
}

// lose: the handles of guest gi that a lock was let go under answer EIO. A write
// that is refused takes its page along. Others in the sandbox may see it until
// then, as with every write that fails: that is not looked at.
func (w *world) lose(gi int) {
	g := &w.g[gi]
	for i := gi * 2; i < gi*2+2; i++ {
		p := &w.p[i]
		if p.lost = p.lost || p.keeps(); p.lost && p.r == rWrite && p.at == atGuest && g.page == present {
			g.page, g.val = noPage, [cells]int8{}
		}
	}
	w.free(gi, 0)
	g.away, g.changed = 0, false
}

// suspend: the host fds of guest gi close.
func (w *world) suspend(gi int) {
	g := &w.g[gi]
	g.fd++
	switch g.away {
	case 0:
		g.away = 1
	case 3:
		g.away = 2
		w.free(gi, 0)
	}
}

// message is the lock request as the channel sees it.
func message(tries bool) []byte {
	b := make([]byte, nodefswire.FuseInHeaderLen+48)
	op := uint32(33)
	if tries {
		op = 32
	}
	binary.LittleEndian.PutUint32(b[4:], op)
	binary.LittleEndian.PutUint32(b[nodefswire.FuseInHeaderLen+32:], syscall.F_WRLCK)
	return b
}

var waiting, trying = message(false), message(true)

// stepOf says what a step is: what of whom.
type stepOf struct {
	what    string
	who     int
	failure bool // nobody needs it to get on
}

// next calls do with every world that one step can make of w0.
func (m *lockModel) next(w0 *world, do func(s stepOf, a []any, w *world)) {
	step := func(failure bool, who int, f func(w *world), what string, a ...any) {
		w := *w0
		f(&w)
		do(stepOf{what, who, failure}, a, &w)
	}
	mayChange := func(h int) bool { return w0.lease == 0 || w0.lease == int8(h)+1 }
	for gi := range w0.g {
		g0, h := &w0.g[gi], m.host(gi)
		mine := func(f func(w *world, g *mGuest)) func(*world) { return func(w *world) { f(w, &w.g[gi]) } }
		name := [...]string{"A", "B"}[gi]
		asks := false
		for i := gi * 2; i < gi*2+2; i++ {
			if m.runs(i) {
				m.program(w0, i, step)
				p := &w0.p[i]
				if p.r == rLock && p.at == atConfirm {
					b := g0.book()
					arrived, lost := b.arrived(sentNote{uint64(p.conn), uint64(p.dn), uint64(p.n)}, uint64(g0.conn))
					asks = asks || !arrived && !lost
				}
			}
		}
		if asks {
			b := g0.book()
			if q := b.ask(uint64(g0.conn), time.Unix(1, 0)); q != 0 && int(g0.nn) < len(g0.notes) {
				step(false, gi, mine(func(_ *world, g *mGuest) { g.keep(b); g.due = false; g.send(-int8(q)) }), "%s is asked about %d", name, q)
			}
			if g0.askedQ != 0 && !g0.due && g0.askedOn == g0.conn {
				step(true, gi, mine(func(_ *world, g *mGuest) { g.due = true }), "%s takes long", name)
			}
		}
		if g0.nn > 0 {
			drops := g0.notes[0] > 0
			if !drops || g0.page == noPage || g0.page == present {
				step(false, gi, mine(func(_ *world, g *mGuest) {
					n := g.notes[0]
					copy(g.notes[:], g.notes[1:])
					g.nn--
					g.notes[g.nn] = 0
					if n > 0 {
						g.page, g.val = noPage, [cells]int8{}
					} else {
						g.reply = max(g.reply, uint8(-n))
					}
				}), "%s's kernel does %d", name, g0.notes[0])
			}
		}
		if g0.reply != 0 && g0.conn != 0 {
			step(false, gi, mine(func(_ *world, g *mGuest) {
				b := g.book()
				b.answered(uint64(g.reply))
				g.keep(b)
				g.reply = 0
			}), "%s's kernel has answered %d", name, g0.reply)
		}
		if g0.conn != 0 && w0.cuts < m.cuts {
			for kept := int8(0); kept <= g0.nn; kept++ { // what the relay had already
				step(true, gi, mine(func(w *world, g *mGuest) { w.cuts++; w.cut(gi, kept) }), "%s is cut off, %d notifications stay", name, kept)
			}
		}
		m.away(w0, gi, name, step)
		if w0.moves < m.moves && g0.away == 0 {
			step(true, gi, mine(func(w *world, g *mGuest) { w.moves++; w.suspend(gi) }), "%s's files move", name)
		}
		if g0.conn == 0 {
			step(false, gi, mine(func(w *world, g *mGuest) {
				g.conns++
				g.conn, g.asleep = g.conns, false
				if g.away == 3 { // an answer that is looked at now may say no
					g.away = 2
					w.free(gi, 0)
				}
				for i := gi * 2; i < gi*2+2; i++ {
					if p := &w.p[i]; p.at == atKept {
						p.at = atSent
						if p.r == rLock && p.fd != g.fd && !m.noCheck {
							p.ok = false // lockGrant.check
						}
					}
				}
			}), "%s is back", name)
			if w0.naps < m.naps && !g0.asleep {
				step(true, gi, mine(func(w *world, g *mGuest) { w.naps++; w.suspend(gi); g.asleep = true }), "%s was away too long", name)
			}
		}
		if g0.lease != 0 {
			step(false, gi, mine(func(_ *world, g *mGuest) { g.lease = 0 }), "%s's lease ends", name)
		} else if w0.lease == int8(h)+1 && w0.leases < m.leases && g0.conn != 0 && w0.g[1-gi].lease == 0 {
			step(true, gi, mine(func(w *world, g *mGuest) { w.leases++; g.lease = w.leases + 1 }), "%s gets a lease", name)
		}
	}
	for h := range w0.c {
		if m.oneHost && h == 1 {
			continue
		}
		c0 := &w0.c[h]
		if c0.unsaved() && mayChange(h) {
			step(false, h, func(w *world) { w.publish(&w.c[h]) }, "host %d saves", h)
		}
		if !c0.unsaved() && c0.ver < w0.ver {
			step(false, h, func(w *world) { w.adopt(&w.c[h]) }, "host %d hears of version %d", h, w0.ver)
		}
		guests := w0.g[h].lease != 0 || m.oneHost && w0.g[1].lease != 0
		if w0.lease == int8(h)+1 && !guests && !c0.unsaved() {
			step(false, h, func(w *world) { w.lease = 0 }, "host %d's lease ends", h)
		}
		if w0.lease == 0 && w0.leases < m.leases {
			step(true, h, func(w *world) { w.lease = int8(h) + 1 }, "host %d gets the lease", h)
		}
		for c, l := range w0.lock {
			if l == freeSoon+int8(h) && (!c0.unsaved() || w0.lease == int8(h)+1) {
				step(false, h, func(w *world) { w.lock[c] = 0 }, "lock %d is freed with its host fd", c)
			}
		}
	}
}

func (w *world) cut(gi int, kept int8) {
	g := &w.g[gi]
	g.conn = 0
	for i := kept; i < g.nn; i++ {
		g.notes[i] = 0
	}
	g.nn = kept
	for i := gi * 2; i < gi*2+2; i++ {
		if p := &w.p[i]; p.at == atSent {
			p.at = atKept
		}
	}
}

// program is what program i, its request and its answer can do next.
func (m *lockModel) program(w0 *world, i int, step func(bool, int, func(*world), string, ...any)) {
	gi := i / 2
	p0, g0, h := &w0.p[i], &w0.g[gi], m.host(gi)
	c0 := &w0.c[h]
	name := [...]string{"A1", "A2", "B1", "B2"}[i]
	does := func(what string, f func(w *world, p *mProg, g *mGuest)) {
		step(false, i, func(w *world) { f(w, &w.p[i], &w.g[gi]) }, "%[2]s "+what, i, name)
	}
	mayChange := w0.lease == 0 || w0.lease == int8(h)+1
	held := w0.lock[p0.cell] == int8(i)+1
	has := held && g0.away < 2 // for sure: once it is taken back, it may be lost yet

	if p0.r == rNone { // the program itself
		switch p0.pc {
		case pIdle:
			if p0.left == 0 || p0.lost {
				return // done, or it will get nothing but errors
			}
			for c := range int8(cells) {
				if c == p0.cell || m.randomCells {
					does([...]string{"asks for lock 0", "asks for lock 1"}[c], func(_ *world, p *mProg, _ *mGuest) { p.cell = c; p.request(rLock) })
				}
			}
		case pRead:
			switch g0.page {
			case present:
				does("reads its page", func(w *world, p *mProg, g *mGuest) {
					p.v = g.val[p.cell]
					if has && p.v != w.want[p.cell] {
						fail("%s reads %d under lock %d, which %d additions were made under", name, p.v, p.cell, w.want[p.cell])
					}
					p.pc = pWrite
				})
			case noPage:
				does("asks for the page", func(_ *world, p *mProg, g *mGuest) { g.page = filling; p.request(rRead) })
			}
		case pWrite:
			// The kernel writes a file one write at a time.
			if w0.p[i^1].r != rWrite && (g0.page == noPage || g0.page == present) {
				does("writes", func(w *world, p *mProg, g *mGuest) {
					if p.undone = !has; has {
						w.want[p.cell]++
					}
					if g.page == present && has {
						g.val[p.cell] = p.v + 1
					} else if g.page == present {
						// The page has it at once and loses it with the error: as
						// with every write that is refused, others in the sandbox may
						// see it until then. That is not looked at here.
					} else {
						g.page = writing
						p.val[0] = 1 // it holds the page
					}
					p.request(rWrite)
				})
			}
		case pWrote:
			if p0.again {
				does("goes on", func(_ *world, p *mProg, _ *mGuest) { p.again = false; p.pc = pRead })
			} else {
				does("unlocks", func(_ *world, p *mProg, _ *mGuest) { p.pc = pLeave; p.request(rUnlock) })
			}
		}
		return
	}

	answer := func(w *world, p *mProg, g *mGuest, ok bool) {
		p.ok = ok
		p.at = atKept
		if g.conn != 0 {
			p.at = atSent
		}
		if p.placed {
			p.placed = false
			g.used--
		}
	}
	switch p0.at {
	case atGuest: // the host takes it
		if g0.conn == 0 || g0.away != 0 {
			return
		}
		if p0.lost {
			does("has an error", func(w *world, p *mProg, g *mGuest) { answer(w, p, g, false) })
			return
		}
		placed := p0.r == rLock && (m.waitsPlaced || !waitsForLock(map[bool][]byte{true: trying, false: waiting}[m.tries]))
		if g0.used >= m.places && (placed || p0.r != rLock) {
			return // it queues
		}
		switch p0.r {
		case rLock:
			does("is at the host", func(_ *world, p *mProg, g *mGuest) {
				p.at = atAway
				if placed {
					p.placed = true
					g.used++
				}
			})
		case rRead:
			does("is read for", func(w *world, p *mProg, g *mGuest) { p.val = w.c[h].view(); g.read = m.agent; answer(w, p, g, true) })
		case rWrite:
			past := m.oldName && gi == 0
			if other := 1 - gi; m.host(other) == h && w0.g[other].lease != 0 && !past {
				return // touch: that lease ends first
			}
			if other := 1 - gi; m.host(other) == h && int(w0.g[other].nn) == len(w0.g[other].notes) {
				return
			}
			does("is written for", func(w *world, p *mProg, g *mGuest) {
				if p.undone {
					p.undone = false
					w.want[p.cell]++
					if g.page == present {
						g.val[p.cell] = p.v + 1
					}
				}
				if !held || p.v+1 != w.want[p.cell] {
					fail("%s writes %d, its lock %d: %v, after %d additions", name, p.v+1, p.cell, held, w.want[p.cell])
				}
				if o := &w.g[1-gi]; m.host(1-gi) == h && o.away > 1 {
					o.changed = true
				}
				w.c[h].own[p.cell], w.c[h].dirty[p.cell] = p.v+1, true
				if past {
					if m.toldFirst {
						w.changedFile(m, gi)
					}
					p.at = atWritten
					return
				}
				if o := &w.g[1-gi]; m.host(1-gi) == h { // changedInode
					o.sent++
					o.send(int8(o.sent))
				}
				answer(w, p, g, true)
			})
		case rUnlock:
			if !c0.unsaved() || w0.lease == int8(h)+1 || !held {
				does("is unlocked for", func(w *world, p *mProg, g *mGuest) {
					if held {
						w.lock[p.cell] = 0
					}
					answer(w, p, g, true)
				})
			}
		}
	case atWritten:
		does("has the others told", func(w *world, p *mProg, g *mGuest) {
			if !m.untold && !m.toldFirst {
				w.changedFile(m, gi)
			}
			answer(w, p, g, true)
		})
	case atAway:
		if g0.conn != 0 && g0.away == 0 {
			does("asks the service", func(_ *world, p *mProg, g *mGuest) {
				p.at, p.fd, p.asked, p.told = atService, g.fd, g.lease, false
			})
		}
	case atService:
		switch {
		case p0.fd != g0.fd:
			does("waited on a closed host fd", func(_ *world, p *mProg, _ *mGuest) { p.at = atAway })
		case w0.lock[p0.cell] == 0 && mayChange:
			does("is granted the lock", func(w *world, p *mProg, _ *mGuest) { w.lock[p.cell] = int8(i) + 1; p.at = atGranted })
		case w0.lock[p0.cell] != 0 && m.tries:
			does("is refused the lock", func(w *world, p *mProg, g *mGuest) { answer(w, p, g, false) })
		}
	case atGranted: // lockBarrier
		if c0.unsaved() && !m.noPublish && c0.ver < w0.ver {
			return // host saves first
		}
		if mayChange {
			does("has what was saved", func(w *world, p *mProg, _ *mGuest) {
				if !w.c[h].unsaved() {
					w.adopt(&w.c[h])
				}
				p.at = atBarred
			})
		}
	case atBarred:
		if p0.fd != g0.fd {
			does("lost it with its host fd", func(_ *world, p *mProg, _ *mGuest) { p.at = atAway })
			return
		}
		does("looks at its pages", func(_ *world, p *mProg, g *mGuest) {
			p.now = g.lease
			p.at = atDrop
			if m.noDrop || g.cache().stay(p.under(p.now)) {
				p.at = atAnswer
			}
			if p.placed && !m.noPark {
				p.placed = false
				g.used--
			}
		})
	case atDrop:
		if int(g0.nn) < len(g0.notes) {
			does("has the page dropped", func(_ *world, p *mProg, g *mGuest) {
				p.conn, p.dn = g.conn, g.done
				g.sent++
				p.n = g.sent
				g.send(int8(p.n))
				p.at = atConfirm
			})
		}
	case atConfirm:
		b := g0.book()
		arrived, lost := b.arrived(sentNote{uint64(p0.conn), uint64(p0.dn), uint64(p0.n)}, uint64(g0.conn))
		switch {
		case arrived || m.noConfirm:
			does("has no old page", func(_ *world, p *mProg, g *mGuest) {
				l := g.cache()
				asked := p.asked
				if m.onlyNow {
					asked = p.now
				}
				l.dropped(p.under(asked), p.under(p.now))
				g.sole = uint8(l.sole)
				p.at = atAnswer
			})
		case lost && g0.conn != 0:
			does("has the page dropped again", func(_ *world, p *mProg, _ *mGuest) { p.at = atDrop })
		}
		if w0.lates < m.lates {
			step(true, i, func(w *world) {
				w.lates++
				p, g := &w.p[i], &w.g[gi]
				if p.fd != g.fd {
					p.at = atAway
					return
				}
				w.lock[p.cell] = freeSoon + int8(h)
				p.done()
				p.pc, p.left = pDead, 0
				if g.conn != 0 {
					w.cut(gi, g.nn)
				}
			}, "%[2]s gets no lock, for it took too long", i, name)
		}
	case atAnswer:
		if p0.fd != g0.fd && !m.noCheck {
			does("lost it with its host fd", func(_ *world, p *mProg, _ *mGuest) { p.at = atAway })
			return
		}
		does("is answered", func(w *world, p *mProg, g *mGuest) { answer(w, p, g, true) })
	case atSent:
		if p0.r == rWrite && m.agent && !p0.looked {
			switch q := &w0.p[i^1]; { // the guest's other program
			case g0.read && q.r == rRead && q.at != atGuest:
				// That may have been answered before this write was. It does not
				// wait for this one.
			case g0.read && g0.page == present && g0.val[p0.cell] != p0.v+1:
				does("has an older page dropped", func(_ *world, p *mProg, g *mGuest) { g.page = noPage; p.looked = true })
			default:
				does("finds no older page", func(_ *world, p *mProg, _ *mGuest) { p.looked = true })
			}
			return
		}
		does("has the answer", func(w *world, p *mProg, g *mGuest) {
			r, ok, val := p.r, p.ok, p.val
			p.done()
			switch r {
			case rLock:
				if !ok {
					return
				}
				has := !p.lost && g.away == 0
				for j := range w.p {
					if q := &w.p[j]; has && j != i && q.holds() && q.cell == p.cell && !q.lost && w.g[j/2].away == 0 {
						fail("%s and program %d both have lock %d", name, j, p.cell)
					}
				}
				if has && !held {
					fail("%s is told that it has lock %d, and has not", name, p.cell)
				}
				p.pc = pRead
			case rRead:
				if g.page, g.val = present, val; !ok {
					g.page, g.val, p.pc, p.left = noPage, [cells]int8{}, pDead, 0
				}
			case rWrite:
				if val[0] == 1 {
					g.page = noPage
				}
				g.read = false
				if p.pc = pWrote; !ok {
					p.pc, p.left = pDead, 0
				}
			case rUnlock:
				if p.pc = pIdle; !ok {
					p.pc, p.left = pDead, 0
					return
				}
				p.left--
				p.again = m.twice && p.left > 0
				p.v = 0
			}
		})
	}
}

// over: every program has made its additions or has a stale handle. Then the
// numbers must be right.
func (m *lockModel) over(w *world) bool {
	for i := range w.p {
		if p := &w.p[i]; p.pc != pDead && (p.left > 0 && !p.lost || p.pc != pIdle) {
			return false
		}
	}
	for _, c := range w.c {
		if c.unsaved() {
			return false // it saves them yet
		}
	}
	if w.saved != w.want {
		fail("the numbers are %d after %d additions", w.saved, w.want)
	}
	return true
}

func try(f func()) (bad string) {
	defer func() {
		switch e := recover().(type) {
		case nil:
		case wrong:
			bad = e.what
		default:
			panic(e)
		}
	}()
	f()
	return ""
}

// tidy writes w as every world is written that goes on in the same way: what no
// step looks at any more is 0, and what is only compared counts from there.
func (w *world) tidy() {
	const none, old, this = 0, 1, 2
	which := func(to *uint8, is uint8) {
		switch *to {
		case none:
		case is:
			*to = this
		default:
			*to = old
		}
	}
	for gi := range w.g {
		g := &w.g[gi]
		number := func(n *uint8) { *n = max(*n, g.done) - g.done }
		now := g.lease
		lease := func(l *uint8) { // one that is over is as good as none
			if which(l, now); *l == old {
				*l = none
			}
		}
		for i := gi * 2; i < gi*2+2; i++ {
			p := &w.p[i]
			lock := p.r == rLock && p.at >= atService
			if p.fd != g.fd && lock {
				p.fd = 255 // closed
			} else {
				p.fd = 0
			}
			if !lock || p.at > atConfirm {
				p.asked, p.now, p.told = 0, 0, false
			}
			lease(&p.asked)
			lease(&p.now)
			if !lock || p.at != atConfirm {
				p.conn, p.dn, p.n = 0, 0, 0
			}
			which(&p.conn, g.conn)
			number(&p.dn)
			number(&p.n)
			if p.pc == pWrite {
				p.v -= w.want[p.cell]
			} else {
				p.v = 0
			}
			for c := range p.val {
				if p.r == rRead && p.at >= atAnswer {
					p.val[c] -= w.want[c]
				}
			}
		}
		g.changed = g.changed && g.away > 1
		lease(&g.sole)
		lease(&g.lease)
		which(&g.askedOn, g.conn)
		g.due = g.due && g.askedOn == this
		which(&g.conn, g.conn)
		g.conns, g.fd = max(g.conn, old), 0
		number(&g.askedQ)
		number(&g.sent)
		number(&g.reply)
		var notes [len(g.notes)]int8
		nn := int8(0)
		for _, n := range g.notes[:g.nn] {
			if n > 0 {
				n = 1
			} else if n = min(n+int8(g.done), 0); n == 0 {
				continue // a question that has its answer
			}
			notes[nn] = n
			nn++
		}
		g.notes, g.nn, g.done = notes, nn, 0
		for c := range g.val {
			if g.val[c] -= w.want[c]; g.page != present {
				g.val[c] = 0
			}
		}
	}
	for h := range w.c {
		c := &w.c[h]
		c.ver = 1 - min(w.ver-c.ver, 1)
		for i := range c.own {
			c.base[i] -= w.want[i]
			if c.own[i] -= w.want[i]; !c.dirty[i] {
				c.own[i] = 0
			}
		}
	}
	w.ver = 1
	for i := range w.saved {
		w.saved[i] -= w.want[i]
	}
	w.want = [cells]int8{}
}

// all goes through every order there is, up to most worlds. It returns how many
// it saw, and what is wrong with the first bad one, with the shortest way there.
func (m *lockModel) all(most int) (seen int, bad string, whole bool) {
	type from struct {
		w    uint64
		step uint16
	}
	seed := maphash.MakeSeed()
	id := func(w *world) uint64 { return maphash.Comparable(seed, *w) }
	first := m.first()
	first.tidy()
	start := id(&first)
	was := map[uint64]from{start: {}}
	try := func(w *world, do func(k uint16, w *world)) string {
		over, on, k := false, false, uint16(0)
		bad := try(func() {
			over = m.over(w)
			m.next(w, func(of stepOf, _ []any, n *world) {
				do(k, n)
				on = on || !of.failure
				k++
			})
		})
		if bad == "" && !on && !over {
			bad = "nobody gets on"
		}
		return bad
	}
	way := func(at uint64) string {
		var steps []uint16
		for f := was[at]; f.w != 0; f = was[f.w] {
			steps = append(steps, f.step)
		}
		slices.Reverse(steps)
		w, out := m.first(), ""
		for _, s := range steps {
			var k uint16
			next := w
			m.next(&w, func(of stepOf, a []any, n *world) {
				if k == s {
					next = *n
					out += "\n  " + fmt.Sprintf(of.what, a...)
				}
				k++
			})
			w = next
		}
		return try(&w, func(uint16, *world) {}) + out
	}
	now := []world{first}
	for len(now) > 0 {
		var then []world
		for i := range now {
			w := &now[i]
			at := id(w)
			if try(w, func(k uint16, n *world) {
				n.tidy()
				if nid := id(n); was[nid] == (from{}) && nid != start {
					was[nid] = from{at, k}
					then = append(then, *n)
				}
			}) != "" {
				return len(was), way(at), false
			}
			if len(was) > most {
				return len(was), "", false
			}
		}
		now = then
	}
	return len(was), "", true
}

// walk goes one way at random, then to the end without a further failure. Some
// steps are slow in it, others each time than the last: that is how something
// comes much later than it mostly does.
func (m *lockModel) walk(rnd *rand.Rand, steps int) (bad string) {
	type succ struct {
		of stepOf
		a  []any
		w  world
	}
	w := m.first()
	var way, can []succ
	slow := map[stepOf]bool{}
	for i := 0; ; i++ {
		can = can[:0]
		over := false
		bad = try(func() {
			over = m.over(&w)
			m.next(&w, func(of stepOf, a []any, n *world) {
				if !of.failure || i <= steps {
					can = append(can, succ{of, a, *n})
				}
			})
		})
		switch {
		case bad != "":
		case over:
			return ""
		case !slices.ContainsFunc(can, func(c succ) bool { return !c.of.failure }):
			bad = "nobody gets on"
		case i > steps+20000:
			bad = "they never get to the end"
		}
		if bad != "" {
			for _, s := range way[max(0, len(way)-60):] {
				bad += "\n  " + fmt.Sprintf(s.of.what, s.a...)
			}
			return bad
		}
		var c succ
		for range 20 {
			c = can[rnd.IntN(len(can))]
			late, known := slow[c.of]
			if !known {
				late = rnd.IntN(4) == 0 || c.of.failure && rnd.IntN(2) == 0
				slow[c.of] = late
			}
			if !late || rnd.IntN(12) == 0 {
				break
			}
		}
		w = c.w
		way = append(way, c)
	}
}

func modelRuns(t *testing.T, def int) int {
	if v, err := strconv.Atoi(os.Getenv("NODEFS_MODEL_RUNS")); err == nil {
		return v
	}
	return def
}

// Every order there is of small cases: each program makes one addition, or two.
func TestLockModelEveryOrder(t *testing.T) {
	for _, tc := range []struct {
		name string
		long bool // not each time: NODEFS_MODEL_RUNS
		m    lockModel
	}{
		{"two by two", false, lockModel{programs: 4, places: 1, adds: 1}},
		{"no waiting", false, lockModel{programs: 3, places: 1, adds: 1, tries: true}},
		{"a cut", false, lockModel{programs: 3, places: 1, adds: 1, cuts: 1}},
		{"a long cut", false, lockModel{programs: 3, places: 1, adds: 1, cuts: 1, naps: 1, sameCell: true}},
		{"a lease", false, lockModel{programs: 3, places: 1, adds: 1, leases: 1}},
		{"too late", false, lockModel{programs: 3, places: 1, adds: 1, lates: 1}},
		{"two additions, leases", false, lockModel{programs: 2, places: 1, adds: 2, leases: 3}},
		{"one host", false, lockModel{programs: 3, places: 1, adds: 1, oneHost: true}},
		{"files move", false, lockModel{programs: 2, places: 1, adds: 2, moves: 1, sameCell: true}},
		{"files move, three programs", true, lockModel{programs: 3, places: 1, adds: 1, moves: 1}},
		{"files move, a lease", true, lockModel{programs: 2, places: 1, adds: 2, moves: 1, leases: 1}},
		{"files move, a long cut", true, lockModel{programs: 2, places: 1, adds: 2, moves: 1, cuts: 1, naps: 1, sameCell: true}},
		{"files move, one host", true, lockModel{programs: 3, places: 1, adds: 1, moves: 1, oneHost: true}},
		{"a long cut, two numbers", true, lockModel{programs: 3, places: 1, adds: 1, cuts: 1, naps: 1}},
		{"a long cut, too late", true, lockModel{programs: 3, places: 1, adds: 1, cuts: 1, naps: 1, lates: 1, sameCell: true}},
		{"two additions, cuts", true, lockModel{programs: 2, places: 1, adds: 2, cuts: 2, naps: 1}},
		{"all of that", true, lockModel{programs: 2, places: 1, adds: 1, leases: 1, cuts: 1, naps: 1, lates: 1}},
		{"three programs, all but too late", true, lockModel{programs: 3, places: 1, adds: 1, sameCell: true, leases: 1, cuts: 1, naps: 1}},
		{"two leases", true, lockModel{programs: 3, places: 1, adds: 1, leases: 2}},
		{"open under an old name", false, lockModel{programs: 2, places: 1, adds: 2, oneHost: true, oldName: true, leases: 2}},
		{"open under an old name, three programs", true, lockModel{programs: 3, places: 1, adds: 1, oneHost: true, oldName: true, leases: 1}},
		{"one host, a lease", true, lockModel{programs: 3, places: 1, adds: 1, oneHost: true, leases: 1}},
		{"one host, two by two", true, lockModel{programs: 4, places: 1, adds: 1, oneHost: true}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			most := modelRuns(t, 2_000_000)
			if tc.long && most <= 2_000_000 {
				t.Skip("needs more time: NODEFS_MODEL_RUNS=20000000")
			}
			n, bad, whole := tc.m.all(most)
			if bad != "" {
				t.Fatalf("after %d worlds: %s", n, bad)
			}
			if !whole {
				t.Fatalf("more than %d worlds", most)
			}
			t.Logf("%d worlds", n)
		})
	}
}

// Every part of the protocol is there for a reason: without it the model finds
// what goes wrong.
func TestLockModelMissesEachPart(t *testing.T) {
	for _, tc := range []struct {
		name, want string
		m          lockModel
	}{
		{"pages are never dropped", "reads 1", lockModel{programs: 2, places: 1, adds: 2, sameCell: true, noDrop: true}},
		{"the drop is not confirmed", "reads 1", lockModel{programs: 2, places: 1, adds: 2, sameCell: true, noConfirm: true}},
		{"a kept answer is not looked at again", "and has not", lockModel{programs: 2, places: 1, adds: 1, sameCell: true, cuts: 1, naps: 1, noCheck: true}},
		{"a program goes on without its lock", "writes", lockModel{programs: 2, places: 1, adds: 1, sameCell: true, cuts: 1, naps: 1, noRegain: true}},
		{"a lock is taken back, but nobody looks at the file", "writes", lockModel{programs: 2, places: 1, adds: 1, sameCell: true, cuts: 1, naps: 1, noLook: true}},
		{"files move, and nobody looks at the file", "writes", lockModel{programs: 2, places: 1, adds: 1, sameCell: true, moves: 1, noLook: true}},
		{"unsaved bytes are not saved at a grant", "reads 0", lockModel{programs: 4, places: 4, adds: 1, noPublish: true}},
		{"the lease as the lock was asked for does not count", "reads 0", lockModel{programs: 3, places: 3, adds: 1, leases: 1, onlyNow: true}},
		{"a writer past the lease tells nobody", "reads", lockModel{programs: 2, places: 1, adds: 2, oneHost: true, oldName: true, leases: 1, untold: true}},
		{"who waits for the guest keeps its place", "nobody gets on", lockModel{programs: 4, places: 1, adds: 1, tries: true, noPark: true}},
		{"who waits for a lock takes a place", "nobody gets on", lockModel{programs: 3, places: 1, adds: 1, sameCell: true, waitsPlaced: true}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			n, bad, _ := tc.m.all(4_000_000)
			if !strings.Contains(bad, tc.want) {
				t.Fatalf("after %d worlds, want %q: %s", n, tc.want, bad)
			}
			t.Logf("after %d worlds: %s", n, bad)
		})
	}
}

// Not solved by the host: the page is dropped while a write is on its way,
// another program's read of the page gets to the host first, and its answer
// brings the bytes from before the write back. The program that wrote them, or
// the next one with that lock, can read them if the page stays: under the same
// lock, or under a lease. The guest's agent can prevent it (agent).
func TestLockModelOwnWriteIsStillOpen(t *testing.T) {
	for name, m := range map[string]lockModel{
		"under the same lock": {programs: 3, places: 2, adds: 1, twice: true},
		"under a lease":       {alone: true, places: 2, adds: 2, leases: 1},
	} {
		t.Run(name, func(t *testing.T) {
			n, bad, _ := m.all(4_000_000)
			if !strings.Contains(bad, "reads") {
				t.Fatalf("after %d worlds it does not come any more: this test can go (%s)", n, bad)
			}
			t.Logf("after %d worlds: %s", n, bad)
			m.agent = true
			if n, bad, whole := m.all(4_000_000); bad != "" || !whole {
				t.Fatalf("with the agent's part, after %d worlds: %s", n, bad)
			}
		})
	}
}

// Longer runs, at random.
func randomModel(rnd *rand.Rand) lockModel {
	m := lockModel{ // oldName: with oneHost only
		programs: 3 + rnd.IntN(2), oneHost: rnd.IntN(4) == 0, tries: rnd.IntN(4) == 0, places: int8(1 + rnd.IntN(2)),
		adds: int8(2 + rnd.IntN(4)), leases: uint8(rnd.IntN(6)), cuts: uint8(rnd.IntN(5)), naps: uint8(rnd.IntN(3)), lates: uint8(rnd.IntN(2)), moves: uint8(rnd.IntN(3)),
		randomCells: rnd.IntN(2) == 0, sameCell: rnd.IntN(4) == 0, oldName: rnd.IntN(2) == 0,
	}
	m.agent = m.leases > 0 && m.places > 1 // else what TestLockModelOwnWriteIsStillOpen shows
	return m
}

func TestLockModelAtRandom(t *testing.T) {
	for seed := range uint64(modelRuns(t, 3000)) {
		rnd := rand.New(rand.NewPCG(seed, 7))
		m := randomModel(rnd)
		if bad := m.walk(rnd, 50+rnd.IntN(400)); bad != "" {
			t.Fatalf("seed %d, %+v: %s", seed, m, bad)
		}
	}
}
