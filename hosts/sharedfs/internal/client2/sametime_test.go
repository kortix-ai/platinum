package client2

import (
	"bytes"
	"fmt"
	"io"
	"math/rand"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Three programs of one mount write the same places of a file in random order
// and save it, many saves are under way at once, and each upload and each save
// is late, refused or without an answer as chance has it. Another mount writes a
// place of its own meanwhile. Every write has bytes of its own, so what a place
// holds says who wrote it:
//
//   - a program that was told "saved" finds in the file, at every place, what
//     was there as it asked, or what was written there later;
//   - this mount reads at every place what was written there last;
//   - in the end the file has every place's last write.
//
// The first program writes under a lock at times, and at times that lock is lost
// (its lease at the service has run out, and the other mount has the lock).
// What was written under it and was not saved may go then, and what the others
// had written there before it. So may what the same open file wrote under a lock
// since. Then the program is told. A write that came after it, without the lock,
// stays.

// fate of a request.
const (
	goes = iota
	late // goes when it is let go
	refused
	lateRefused
	unanswered // it is done, and the mount does not hear of it
	fates
)

type fateLine struct {
	http.RoundTripper
	mu      sync.Mutex
	r       *rand.Rand
	calm    bool // no more faults
	waiting []chan struct{}
	log     []string
}

func (l *fateLine) fate(what string) int {
	l.mu.Lock()
	f := goes
	if !l.calm && l.r.Intn(3) > 0 {
		f = l.r.Intn(fates)
	}
	l.note(fmt.Sprintf("%s: %s", what, [...]string{"goes", "late", "refused", "late, refused", "no answer"}[f]))
	var wait chan struct{}
	if f == late || f == lateRefused {
		wait = make(chan struct{})
		l.waiting = append(l.waiting, wait)
	}
	l.mu.Unlock()
	if wait != nil {
		<-wait
	}
	return f
}

func (l *fateLine) note(s string) { l.log = append(l.log, s) }

func (l *fateLine) say(s string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.note(s)
}

// letGo lets the k-th waiting request go (k < 0: all, and no more faults).
func (l *fateLine) letGo(k int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if k < 0 {
		l.calm = true
		for _, w := range l.waiting {
			close(w)
		}
		l.waiting = nil
	} else if n := len(l.waiting); n > 0 {
		k %= n
		close(l.waiting[k])
		l.waiting = append(l.waiting[:k], l.waiting[k+1:]...)
	}
}

func (l *fateLine) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.Method == "PUT" {
		if f := l.fate("upload"); f == refused || f == lateRefused {
			return &http.Response{StatusCode: 403, Body: io.NopCloser(strings.NewReader("")), Request: r, Header: http.Header{}}, nil
		}
	}
	return l.RoundTripper.RoundTrip(r)
}

func (l *fateLine) call(req *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
	if req.Op == wire2.OPublish {
		var is []int
		for _, e := range req.Patch {
			is = append(is, e.I)
		}
		switch l.fate(fmt.Sprintf("save of pieces %v", is)) {
		case refused, lateRefused:
			return nil, syscall.EIO
		case unanswered:
			send()
			return nil, syscall.ETIMEDOUT
		}
	}
	return send()
}

// places of the file: what is between two marks is written as a whole. The last
// one is the other mount's.
var marks = []int64{0, 100, 3000, 5000, cs / 2, cs, cs + 100, 2*cs - 70, 2 * cs, 3 * cs, 3*cs + 4000, 3*cs + 5000}

const (
	places = 11
	theirs = places - 1
)

type sameTime struct {
	*testing.T
	seed  int64
	r     *rand.Rand
	l     *fateLine
	m, o  *Client // the mount, and the other one
	see   *Client
	ino   uint64
	hs    [3]*handle
	other *handle

	hold  *lockTime // the first program's, nil: it has no lock
	last  *lockTime // the last it had through hs[0]
	left  *lockTime // one before that is gone, and what was written under it may go still
	theyH bool      // the other mount has the lock

	saves0 sync.WaitGroup // the first program's under way
	seeing sync.Mutex

	mu    sync.Mutex
	gen   int64              // how often the lock lease ran out
	wrote [places][]wroteOne // every write, in order
	known [places]int        // so many of them were in the file, as the service had it once
	n     byte
	bad   error
}

type wroteOne struct {
	v  byte
	by *handle
	in *lockTime // under this lock
}

// mayGo: w was written under a lock, and that one is gone, or one before it, and
// the program is told by now.
func (w wroteOne) mayGo() bool { return w.in != nil && (w.in.gone || w.by.writeLost()) }

// lockTime is one lock of the first program, from its grant to its end.
type lockTime struct {
	gone bool // lost, or released while something could not be saved
}

const (
	lockOwner = 1
	genShift  = 40
)

// callL: every lease that ran out has a generation of its own.
func (s *sameTime) callL(q wire2.ReqL, send func(wire2.ReqL) (*wire2.RespL, syscall.Errno)) (*wire2.RespL, syscall.Errno) {
	s.mu.Lock()
	gen := s.gen << genShift
	s.mu.Unlock()
	r, errno := send(q)
	if r != nil && r.LockGen != 0 {
		r.LockGen += gen
	}
	return r, errno
}

func (s *sameTime) call(req *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
	return s.l.call(req, func() (*wire2.Resp, syscall.Errno) {
		s.mu.Lock()
		named := req.HeldGen
		if req.HeldGen -= s.gen << genShift; req.HeldGen < 0 || named == 0 {
			req.HeldGen = 0 // the service knows no such lease any more
		}
		s.mu.Unlock()
		defer func() { req.HeldGen = named }()
		return send()
	})
}

func newSameTime(t *testing.T, seed int64) *sameTime {
	see, _, _ := realPair(t, nil)
	s := &sameTime{T: t, seed: seed, r: rand.New(rand.NewSource(seed)), see: see, o: mkLeases(t, see, "o", false)}
	s.m = mkLeases(t, see, "m", false, func(c *Client) {
		s.l = &fateLine{RoundTripper: c.st.hc.Transport, r: rand.New(rand.NewSource(seed + 1<<32))}
		c.st.hc.Transport, c.testCall, c.testCallL = s.l, s.call, s.callL
	})
	s.ino = create(t, see, "f")
	writeAll(t, see, s.ino, 0, make([]byte, marks[places]))
	waitFor(t, func() bool {
		a, e1 := s.m.getattr(s.ino, true)
		b, e2 := s.o.getattr(s.ino, true)
		return e1 == 0 && e2 == 0 && a.Size == marks[places] && b.Size == marks[places]
	})
	for i := range s.hs {
		s.hs[i] = openH(t, s.m, s.ino)
	}
	s.other = openH(t, s.o, s.ino)
	return s
}

func (s *sameTime) fail(format string, a ...any) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.bad == nil {
		s.bad = fmt.Errorf(format, a...)
		s.l.say("--- " + s.bad.Error())
	}
}

// write: who writes places [a, b) at once.
func (s *sameTime) write(h *handle, who string, a, b int) {
	s.mu.Lock()
	s.n++
	v := s.n
	w := wroteOne{v: v, by: h}
	if h == s.hs[0] {
		w.in = s.hold
	}
	for p := a; p < b; p++ {
		s.wrote[p] = append(s.wrote[p], w)
	}
	s.mu.Unlock()
	s.l.say(fmt.Sprintf("%s writes %d at places [%d, %d)%s", who, v, a, b, map[bool]string{true: " under its lock"}[w.in != nil]))
	if _, errno := h.Write(bg, bytes.Repeat([]byte{v}, int(marks[b]-marks[a])), marks[a]); errno != 0 {
		if !s.lost(h) {
			s.fail("%s: write: %v", who, errno)
			return
		}
		s.mu.Lock()
		for p := a; p < b; p++ {
			s.wrote[p][len(s.wrote[p])-1].in = s.goneLock() // not done, or not all of it
		}
		s.mu.Unlock()
		s.reopen()
	}
}

// goneLock is a lock of hs[0] that is gone.
func (s *sameTime) goneLock() *lockTime {
	if s.last != nil && s.last.gone {
		return s.last
	}
	return s.left
}

// lost: h is the first program's, and a lock of it is gone.
func (s *sameTime) lost(h *handle) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return h == s.hs[0] && s.goneLock() != nil && h.writeLost()
}

// lock, unlock: the first program. One that is told that its lock is lost opens
// the file anew.
func (s *sameTime) lock() {
	s.l.say("program 0 locks")
	errno := s.hs[0].Setlk(bg, lockOwner, posixW(0, 9), 0)
	switch {
	case errno == 0:
		s.hold = &lockTime{}
		s.mu.Lock()
		s.last, s.left = s.hold, s.goneLock()
		s.mu.Unlock()
	case errno == syscall.EIO && s.lost(s.hs[0]):
		s.reopen()
	case errno == syscall.EAGAIN && !s.theyH:
		s.fail("program 0: lock refused, and nobody has it")
	} // else what it has to save first could not be saved
}

func (s *sameTime) unlock() {
	s.l.say("program 0 unlocks")
	h, least := s.hs[0], s.since()
	least[theirs] = 0
	errno := h.Setlk(bg, lockOwner, posixU(0, 9), 0)
	s.l.say(fmt.Sprintf("program 0 is told: %v", errno))
	s.hold = nil
	if errno == 0 {
		s.check("program 0 has unlocked, and in the file", s.saved(), least, h)
		return
	}
	s.mu.Lock()
	s.last.gone = true
	s.mu.Unlock()
	if s.lost(h) {
		s.reopen()
	}
}

func (s *sameTime) reopen() {
	s.saves0.Wait() // the kernel closes no file with a request under way
	s.l.say("program 0 opens the file anew")
	h := s.hs[0]
	if errno := h.Flush(bg); errno == 0 {
		s.fail("program 0 closes the file through which it lost its lock, and is told nothing")
	}
	closeH(h, lockOwner)
	h = openH(s.T, s.m, s.ino)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.hs[0], s.hold, s.last, s.left = h, nil, nil, nil
}

// lose: the lease of this mount's locks runs out, and the other mount locks the
// file.
func (s *sameTime) lose() {
	s.l.say("program 0's lock is gone, and the other mount has it")
	s.mu.Lock()
	s.gen++
	s.hold.gone = true
	s.mu.Unlock()
	q := unlockAll(lockKey{s.ino, lockOwner, "p"})
	q.ID = s.m.k.nextID.Add(1)
	if _, errno := s.m.callLNow(q, time.Now().Add(5*time.Second)); errno != 0 {
		s.fail("the end of the lock: %v", errno)
	}
	if errno := s.other.Setlk(bg, lockOwner, posixW(0, 9), 0); errno != 0 {
		s.fail("the other mount's lock: %v", errno)
	}
	s.theyH = true
	switch s.r.Intn(6) {
	case 0: // the mount hears that it has no lock, and takes it for one it released
		s.l.say("a renewal: no lock")
		s.m.renewOnce(nil, 5*time.Second)
	case 1: // or, as the lock's time is over, for one it lost
		s.l.say("a renewal: the lock is lost")
		t := &s.m.locks
		t.mu.Lock()
		for _, e := range t.held {
			e.until = time.Now()
		}
		t.mu.Unlock()
		s.m.renewOnce(nil, 5*time.Second)
	}
}

// since is what has been written so far, as a count per place.
func (s *sameTime) since() (out [places]int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for p := range out {
		out[p] = len(s.wrote[p])
	}
	return out
}

// check: b, read by who, has at every place its write number least[p] or a later
// one, but for what may go with a lock that is gone. told: the open file
// whose program was told that all is saved.
func (s *sameTime) check(who string, b []byte, least [places]int, told *handle) {
	if bad := s.wrong(b, least, told); bad != "" {
		s.fail("%s: %s", who, bad)
	}
}

// wrong is what check finds, "" for nothing.
func (s *sameTime) wrong(b []byte, least [places]int, told *handle) string {
	if int64(len(b)) != marks[places] {
		return fmt.Sprintf("%d bytes, want %d", len(b), marks[places])
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for p := range places {
		part, wrote := b[marks[p]:marks[p+1]], s.wrote[p]
		if bytes.Count(part, part[:1]) != len(part) {
			return fmt.Sprintf("place %d has parts of two writes", p)
		}
		at := 1 + slices.IndexFunc(wrote, func(w wroteOne) bool { return w.v == part[0] })
		if at >= least[p] && (part[0] == 0 || at > 0) {
			continue
		}
		goes := at >= s.known[p] && (at > 0 || part[0] == 0) && least[p] > 0
		if last := wrote[max(least[p]-1, 0)]; !last.mayGo() || last.by == told {
			goes = goes && slices.ContainsFunc(wrote[least[p]:], wroteOne.mayGo)
		}
		if !goes {
			return fmt.Sprintf("place %d has %d; written there were %v, and %d of them before", p, part[0], values(wrote), least[p])
		}
	}
	return ""
}

func values(ws []wroteOne) (vs []byte) {
	for _, w := range ws {
		vs = append(vs, w.v)
	}
	return vs
}

func (s *sameTime) saved() []byte {
	s.seeing.Lock()
	defer s.seeing.Unlock()
	r, errno := s.see.call(wire2.Req{Op: wire2.OGetattr, Ino: s.ino})
	if errno != 0 {
		s.fail("getattr: %v", errno)
		return nil
	}
	fd, _ := s.see.file(s.ino)
	fd.observe(r.Inode)
	b := make([]byte, marks[places]+1)
	n, err := fd.read(b, 0)
	if err != nil {
		s.fail("read: %v", err)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for p := range places {
		s.known[p] = max(s.known[p], 1+slices.IndexFunc(s.wrote[p], func(w wroteOne) bool { return w.v == b[marks[p]] }))
	}
	return b[:n]
}

// during runs f; what it waits for is let go bit by bit.
func (s *sameTime) during(f func()) {
	done := make(chan struct{})
	go func() { defer close(done); f() }()
	for {
		select {
		case <-done:
			return
		case <-time.After(30 * time.Millisecond):
			s.l.letGo(0)
		}
	}
}

func (s *sameTime) run() {
	var saves sync.WaitGroup
	save := func(i int) {
		saves.Add(1)
		h := s.hs[i]
		if i == 0 {
			s.saves0.Add(1)
		}
		least := s.since()
		least[theirs] = 0
		s.l.say(fmt.Sprintf("program %d saves", i))
		go func() {
			defer saves.Done()
			errno := h.Fsync(bg, 0)
			if i == 0 {
				s.saves0.Done()
			}
			s.l.say(fmt.Sprintf("program %d is told: %v", i, errno))
			if errno == 0 {
				s.check(fmt.Sprintf("program %d was told that all is saved, and in the file", i), s.saved(), least, h)
			}
		}()
	}
	for range 12 + s.r.Intn(20) {
		i := s.r.Intn(len(s.hs))
		switch k := s.r.Intn(24); {
		case k < 9:
			a := s.r.Intn(theirs)
			b := min(theirs, a+1+s.r.Intn(3))
			if s.r.Intn(4) == 0 {
				a, b = 0, 5 // a whole piece
			}
			s.during(func() { s.write(s.hs[i], fmt.Sprintf("program %d", i), a, b) })
		case k < 13:
			save(i)
		case k < 14: // as a file written by many is saved while they go on (bgMerge)
			s.during(func() {
				fd := s.hs[0].fd
				fd.mu.Lock()
				var idx []int
				for x := range 4 {
					if fd.dirty[x] {
						idx = append(idx, x)
					}
				}
				if len(idx) == 0 || !fd.mergeOK() || len(fd.flights) >= mergeDepth {
					fd.mu.Unlock()
					return
				}
				s.l.say("saved in the background")
				saves.Add(1)
				go func() {
					defer saves.Done()
					defer fd.mu.Unlock()
					fd.mergeOnce(idx, false)
				}()
			})
		case k < 17:
			s.l.letGo(s.r.Intn(4))
		case k < 18:
			s.write(s.other, "the other mount", theirs, places)
			if errno := s.other.Fsync(bg, 0); errno != 0 {
				s.fail("the other mount's save: %v", errno)
			}
		case k < 22:
			if s.theyH && s.r.Intn(2) == 0 {
				s.l.say("the other mount unlocks")
				if errno := s.other.Setlk(bg, lockOwner, posixU(0, 9), 0); errno != 0 {
					s.fail("the other mount's unlock: %v", errno)
				}
				s.theyH = false
			}
			switch {
			case s.hold == nil:
				s.during(s.lock)
			case s.r.Intn(3) == 0:
				s.during(s.unlock)
			case !s.hold.gone:
				s.lose()
				if s.r.Intn(3) > 0 {
					s.write(s.other, "the other mount", theirs, places)
					if errno := s.other.Fsync(bg, 0); errno != 0 {
						s.fail("the other mount's save: %v", errno)
					}
				}
			}
		default:
			s.during(func() {
				least := s.since()
				least[theirs] = 0
				b := make([]byte, marks[places]+1)
				n, err := s.hs[i].fd.read(b, 0)
				if err != nil {
					s.fail("program %d: read: %v", i, err)
					return
				}
				s.check(fmt.Sprintf("program %d reads", i), b[:n], least, nil)
			})
		}
		if s.r.Intn(3) == 0 {
			time.Sleep(time.Millisecond) // what is under way gets on
		}
	}
	s.l.letGo(-1)
	saves.Wait()
	for i := range s.hs {
		if errno := s.hs[i].Fsync(bg, 0); errno != 0 && !s.lost(s.hs[i]) {
			s.fail("program %d: the last save: %v", i, errno)
		}
	}
	s.check("in the end the file", s.saved(), s.since(), nil)
	closeH(s.hs[0], lockOwner)
	closeH(s.other, lockOwner)
	for p, ws := range s.wrote {
		if s.known[p] < len(ws) && !ws[len(ws)-1].by.writeLost() {
			s.fail("place %d has not its last write, %d, and that program was not told", p, ws[len(ws)-1].v)
		}
	}
}

func TestSavesAtTheSameTimeAgainstTheTruth(t *testing.T) {
	seeds, first := 40, 1
	if v, err := strconv.Atoi(os.Getenv("SFS_TRUTH_SEEDS")); err == nil {
		seeds = v
	}
	if v, err := strconv.Atoi(os.Getenv("SFS_TRUTH_FIRST")); err == nil {
		first = v
	}
	bad := 0
	for seed := first; seed < first+seeds; seed++ {
		t.Run(fmt.Sprint(seed), func(t *testing.T) { // what it stored goes with it
			s := newSameTime(t, int64(seed))
			if s.run(); s.bad == nil {
				return
			}
			if bad++; bad <= 3 {
				t.Errorf("seed %d: %v\n    %s", seed, s.bad, strings.Join(s.l.log, "\n    "))
			}
		})
	}
	t.Logf("%d of %d runs with a finding", bad, seeds)
	if bad > 0 {
		t.Fail()
	}
}
