package client2

import (
	"bytes"
	"fmt"
	"io"
	"math/rand"
	"net/http"
	"os"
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

	mu    sync.Mutex
	wrote [places][]byte // the value of every write, in order
	n     byte
	bad   error
}

func newSameTime(t *testing.T, seed int64) *sameTime {
	see, _, _ := realPair(t, nil)
	s := &sameTime{T: t, seed: seed, r: rand.New(rand.NewSource(seed)), see: see, o: mkLeases(t, see, "o", false)}
	s.m = mkLeases(t, see, "m", false, func(c *Client) {
		s.l = &fateLine{RoundTripper: c.st.hc.Transport, r: rand.New(rand.NewSource(seed + 1<<32))}
		c.st.hc.Transport, c.testCall = s.l, s.l.call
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
	for p := a; p < b; p++ {
		s.wrote[p] = append(s.wrote[p], v)
	}
	s.mu.Unlock()
	s.l.say(fmt.Sprintf("%s writes %d at places [%d, %d)", who, v, a, b))
	if _, errno := h.Write(bg, bytes.Repeat([]byte{v}, int(marks[b]-marks[a])), marks[a]); errno != 0 {
		s.fail("%s: write: %v", who, errno)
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

// check: b, read by who, has at every place its write number least[p] or a later one.
func (s *sameTime) check(who string, b []byte, least [places]int) {
	if int64(len(b)) != marks[places] {
		s.fail("%s: %d bytes, want %d", who, len(b), marks[places])
		return
	}
	s.mu.Lock()
	wrote := s.wrote
	s.mu.Unlock()
	for p := range places {
		part := b[marks[p]:marks[p+1]]
		if bytes.Count(part, part[:1]) != len(part) {
			s.fail("%s: place %d has parts of two writes", who, p)
			return
		}
		if at := 1 + bytes.IndexByte(wrote[p], part[0]); at < least[p] || part[0] != 0 && at == 0 {
			s.fail("%s: place %d has %d; written there were %v, and %d of them before", who, p, part[0], wrote[p], least[p])
			return
		}
	}
}

func (s *sameTime) saved() []byte {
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
	var see sync.Mutex
	save := func(i int) {
		saves.Add(1)
		least := s.since()
		least[theirs] = 0
		s.l.say(fmt.Sprintf("program %d saves", i))
		go func() {
			defer saves.Done()
			errno := s.hs[i].Fsync(bg, 0)
			s.l.say(fmt.Sprintf("program %d is told: %v", i, errno))
			if errno == 0 {
				see.Lock()
				defer see.Unlock()
				s.check(fmt.Sprintf("program %d was told that all is saved, and in the file", i), s.saved(), least)
			}
		}()
	}
	for range 12 + s.r.Intn(20) {
		i := s.r.Intn(len(s.hs))
		switch k := s.r.Intn(20); {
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
				s.check(fmt.Sprintf("program %d reads", i), b[:n], least)
			})
		}
		if s.r.Intn(3) == 0 {
			time.Sleep(time.Millisecond) // what is under way gets on
		}
	}
	s.l.letGo(-1)
	saves.Wait()
	for i := range s.hs {
		if errno := s.hs[i].Fsync(bg, 0); errno != 0 {
			s.fail("program %d: the last save: %v", i, errno)
		}
	}
	s.check("in the end the file", s.saved(), s.since())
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
