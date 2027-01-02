package client2

import (
	"bytes"
	"context"
	"errors"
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

// One file, two mounts that write, append, cut, extend, save and read it in
// random order, and a service that at any one point stops to answer. Beside
// them runs the truth, byte by byte: what each save is to make of the file,
// and what each mount is to see before it.
//
//   - what a save reported as done is in the file, and nothing else;
//   - what a save could not do is still there, and in the file after the next;
//   - what a save without an answer did is not done once more, over what the
//     other mount has saved since;
//   - appended bytes go behind what is there, never over what the other
//     mount appended. What is unsaved beside them is saved first, or in the
//     same version;
//   - a mount reads its own unsaved changes over one saved version, never over
//     parts of two;
//   - when nothing fails, no save and no read does.

// change is one unsaved change of a mount.
type change struct {
	kind byte // 'w' data at off; 'a' data at the end; 'e' at least off long; 'c' cut or extended to off
	off  int64
	data []byte
	in   uint64 // the version it got into although its save failed: its answer was lost
}

// sent is a save as it went out: which request, and the version it made (0: none).
type sent struct {
	req wire2.Req
	ver uint64
}

// play is the file after cs are made to b.
func play(b []byte, cs []change) []byte {
	out := append([]byte(nil), b...)
	grow := func(n int64) {
		if d := n - int64(len(out)); d > 0 {
			out = append(out, make([]byte, d)...)
		}
	}
	for _, c := range cs {
		switch c.kind {
		case 'a':
			out = append(out, c.data...)
		case 'w':
			grow(c.off + int64(len(c.data)))
			copy(out[c.off:], c.data)
		case 'e':
			grow(c.off)
		case 'c':
			grow(c.off)
			out = out[:c.off]
		}
	}
	return out
}

// step is one step of a run.
type step struct {
	who     int    // which mount
	do      string // write, append, truncate, save, ask (only for what has no answer), read, lease
	off, n  int64
	old     bool // write what an earlier version had there
	more    bool // save: 90 bytes are appended while the append is on its way
	failAt  int  // from its failAt-th request on (1 = first), the service does not answer this step
	refused bool // the request does not get there (else: its answer is lost)
}

func (s step) String() string {
	out := fmt.Sprintf("%c %s", 'A'+s.who, s.do)
	switch s.do {
	case "write", "read":
		out += fmt.Sprintf(" [%d, +%d)", s.off, s.n)
	case "append", "truncate":
		out += fmt.Sprintf(" %d", s.n)
	}
	if s.old {
		out += " as it was before"
	}
	if s.more {
		out += ", more is appended meanwhile"
	}
	if s.failAt > 0 {
		out += fmt.Sprintf(" (request %d on: refused %v)", s.failAt, s.refused)
	}
	return out
}

// line is a mount's way to the service: the metadata calls (testCall) and the
// chunk requests (RoundTrip).
type line struct {
	http.RoundTripper
	mu      sync.Mutex
	n       int // requests in this step
	failAt  int
	refused bool
	during  func() // runs as an append goes out
	sent    []sent // in this step
}

func (l *line) begin(failAt int, refused bool) {
	l.mu.Lock()
	l.n, l.failAt, l.refused, l.sent = 0, failAt, refused, nil
	l.mu.Unlock()
}

func (l *line) next() (down, refused bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.n++
	return l.failAt > 0 && l.n >= l.failAt, l.refused
}

func (l *line) RoundTrip(r *http.Request) (*http.Response, error) {
	if down, _ := l.next(); down {
		return &http.Response{StatusCode: 403, Body: io.NopCloser(strings.NewReader("")), Request: r, Header: http.Header{}}, nil
	}
	return l.RoundTripper.RoundTrip(r)
}

func (l *line) call(req *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
	if req.Op == wire2.OAppend && l.during != nil {
		l.during()
	}
	down, refused := l.next()
	var r *wire2.Resp
	errno := syscall.EIO
	if !(down && refused) {
		r, errno = send()
	}
	if req.Op == wire2.OPublish || req.Op == wire2.OAppend {
		x := sent{req: *req}
		if errno == 0 {
			x.ver = r.Inode.Ver
		}
		l.mu.Lock()
		l.sent = append(l.sent, x)
		l.mu.Unlock()
	}
	if down && !refused {
		return nil, syscall.ETIMEDOUT
	}
	return r, errno
}

// writer is one of the two mounts.
type writer struct {
	c       *Client
	l       *line
	fd      *fileData
	pending []change
	carry   map[uint64][]int // by request: which of pending it took along
}

// has: cs are all that is unsaved.
func (w *writer) has(cs ...change) { w.pending, w.carry = cs, map[uint64][]int{} }

// add: c is unsaved too. Appended bytes stay the last ones: they go behind
// whatever else is saved with them.
func (w *writer) add(c change) {
	at := len(w.pending)
	for c.kind != 'a' && at > 0 && w.pending[at-1].kind == 'a' {
		at--
	}
	w.pending = slices.Insert(w.pending, at, c)
	for _, is := range w.carry {
		for k := range is {
			if is[k] >= at {
				is[k]++
			}
		}
	}
}

// settle is what the saves of a step mean for w's pending changes: a request
// takes along what no version has yet as it first goes out (an append: appended
// bytes; a save of ranges: the other changes, and as many appended bytes as it
// says; another one: the other changes, if there are any), and brings that when
// it is done, then or as it is asked for again. It returns what got in, and with
// what each version of vers that it made but was not looked at came to be.
func (w *writer) settle(saves []sent, vers map[uint64][]byte) (in []change) {
	for _, x := range saves {
		if _, again := w.carry[x.req.ID]; !again {
			var is []int
			room := len(x.req.Data) // for appended bytes
			if x.req.Merge {
				room = int(x.req.Tail)
			} else if x.req.Op == wire2.OPublish {
				room = 1 << 40
			}
			for i, c := range w.pending { // appended bytes are the last ones
				switch {
				case c.in != 0:
				case c.kind == 'a':
					if room -= len(c.data); room >= 0 {
						is = append(is, i)
					}
				case x.req.Op == wire2.OPublish:
					is = append(is, i)
					if !x.req.Merge {
						room = 0
					}
				}
			}
			w.carry[x.req.ID] = is
		}
		if x.ver == 0 {
			continue
		}
		var new []change
		for _, i := range w.carry[x.req.ID] {
			if c := &w.pending[i]; c.in == 0 {
				c.in = x.ver
				new = append(new, *c)
			}
		}
		if base, ok := vers[x.ver-1]; ok && vers[x.ver] == nil {
			vers[x.ver] = play(base, new)
		}
		in = append(in, new...)
	}
	return in
}

// keep is what of w's changes is not in version ver.
func (w *writer) keep(ver uint64) {
	var rest []change
	at := map[int]int{}
	for i, c := range w.pending {
		if c.in == 0 || c.in > ver {
			at[i] = len(rest)
			rest = append(rest, c)
		}
	}
	w.pending = rest
	for id, is := range w.carry {
		var out []int
		for _, i := range is {
			if j, ok := at[i]; ok {
				out = append(out, j)
			}
		}
		w.carry[id] = out
	}
}

// slowest is how long a slow machine's disk may stand still.
const slowest = time.Minute

type truth struct {
	t      *testing.T
	r      *Client // reads what the service has
	w      [2]*writer
	leases bool
	open   bool // programs have the file open for writing: a save without an answer is sent again
	dir    uint64
	ino    uint64
	ver    uint64            // the version the service has
	vers   map[uint64][]byte // what each version holds
	chunks map[string][]byte
	runs   int
	slow   bool // the last step failed for want of time: a slow machine
}

func newTruth(t *testing.T, leases bool) *truth {
	t.Helper()
	_, _, mk := realPair(t, nil)
	r := mkWith(t, mk, "reader", func(c *Config) { c.ReqTimeout = time.Minute }) // a slow machine
	tr := &truth{t: t, r: r, leases: leases}
	for i := range tr.w {
		c, err := New(Config{Metad: r.cfg.Metad, HTTP: r.cfg.HTTP, Vol: r.cfg.Vol, Cache: t.TempDir(), ID: fmt.Sprint("w", i), Mountpoint: "/x", NoLeases: !leases})
		if err != nil {
			t.Fatal(err)
		}
		l := &line{RoundTripper: c.st.hc.Transport}
		c.st.hc.Transport, c.testCall = l, l.call
		c.cfg.ReqTimeout = 200 * time.Millisecond
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(c.Close)
		tr.w[i] = &writer{c: c, l: l}
	}
	return tr
}

// saved reads the file as the service has it, chunk by chunk.
func (tr *truth) saved() (uint64, []byte, error) {
	for _, w := range tr.w {
		errno := w.c.flushFor(tr.ino)
		for end := time.Now().Add(slowest); errno == syscall.ETIMEDOUT && time.Now().Before(end); {
			errno = w.c.flushFor(tr.ino)
		}
		if errno != 0 {
			return 0, nil, fmt.Errorf("a lease's queue does not commit: %v", errno)
		}
	}
	r, errno := tr.r.call(wire2.Req{Op: wire2.OGetattr, Ino: tr.ino})
	if errno != 0 {
		return 0, nil, errno
	}
	in := r.Inode
	if tr.vers[in.Ver] != nil {
		return in.Ver, tr.vers[in.Ver], nil
	}
	out := make([]byte, in.Size)
	if in.NChunks == 0 {
		if int64(len(in.Inline)) != in.Size {
			return 0, nil, fmt.Errorf("version %d: %d bytes inline, size %d", in.Ver, len(in.Inline), in.Size)
		}
		copy(out, in.Inline)
		return in.Ver, out, nil
	}
	if in.NChunks != nchunks(in.Size, cs) {
		return 0, nil, fmt.Errorf("version %d: %d chunks, size %d", in.Ver, in.NChunks, in.Size)
	}
	r, errno = tr.r.call(wire2.Req{Op: wire2.OGetChunks, Ino: tr.ino, Ver: in.Ver, Limit: in.NChunks})
	if errno != 0 {
		return 0, nil, errno
	}
	for i, sha := range r.Chunks {
		b := tr.chunks[sha]
		if b == nil {
			ctx, cancel := context.WithTimeout(context.Background(), slowest)
			var err error
			b, err = tr.r.st.getChunk(ctx, sha)
			cancel()
			if err != nil {
				return 0, nil, fmt.Errorf("version %d names chunk %d, which is not stored: %v", in.Ver, i, err)
			}
			tr.chunks[sha] = b
		}
		if l := min(cs, in.Size-int64(i)*cs); int64(len(b)) < l { // a cache reads its old bytes behind it
			return 0, nil, fmt.Errorf("version %d: chunk %d has %d bytes of %d", in.Ver, i, len(b), l)
		}
		copy(out[int64(i)*cs:], b)
	}
	return in.Ver, out, nil
}

func diff(got, want []byte) string {
	for i := range min(len(got), len(want)) {
		if got[i] != want[i] {
			j := i
			for j < min(len(got), len(want)) && got[j] != want[j] {
				j++
			}
			return fmt.Sprintf("%d bytes, want %d; [%d, %d) differ (%x.., want %x..)", len(got), len(want), i, j, got[i:min(j, i+4)], want[i:min(j, i+4)])
		}
	}
	return fmt.Sprintf("%d bytes, want %d", len(got), len(want))
}

// fetched waits until no piece is on its way here.
func (w *writer) fetched() {
	for {
		w.fd.mu.Lock()
		n := len(w.fd.inflight)
		w.fd.mu.Unlock()
		if n == 0 {
			return
		}
		time.Sleep(time.Millisecond)
	}
}

func (w *writer) unsaved() bool {
	w.fd.mu.Lock()
	defer w.fd.mu.Unlock()
	return w.fd.isDirty() || w.fd.unk != nil
}

// view is what w is to read, by the version its file is on (whether or not that
// is here yet: bytes appended meanwhile wait for it).
func (tr *truth) view(w *writer) ([]byte, error) {
	ver := w.ver()
	base, ok := tr.vers[ver]
	if !ok {
		return nil, fmt.Errorf("the file is on version %d, which nobody saved", ver)
	}
	w.keep(ver)
	return play(base, w.pending), nil
}

// errUnlike: in the end a mount reads something else than the service has, for the
// same version. Nothing excuses that.
var errUnlike = errors.New("not what the service has")

// order is run, made again if it fails after more than openPubAfter: the mounts may
// have saved by themselves then (openPublisher), at a time that no step says.
func (tr *truth) order(steps []step) (reqs []int, err error) {
	for try := 0; ; try++ {
		t0 := time.Now()
		reqs, err = tr.run(steps)
		if err == nil || time.Since(t0) < openPubAfter || try == 4 || errors.Is(err, errUnlike) {
			return reqs, err
		}
		tr.t.Logf("made again, it took %v: %v", time.Since(t0).Round(time.Millisecond), err)
	}
}

// run makes the steps to a new file. The error is the first thing that is not
// as it is to be; reqs: how many requests each step sent.
func (tr *truth) run(steps []step) (reqs []int, err error) {
	tr.runs++
	name := fmt.Sprint("d", tr.runs)
	ino, _ := tr.r.allocIno()
	r, errno := tr.r.call(wire2.Req{Op: wire2.OMkdir, Parent: 1, Name: name, Mode: 0o755, NewIno: ino})
	if errno != 0 {
		return nil, errno
	}
	tr.dir = r.Inode.Ino
	ino, _ = tr.r.allocIno()
	if r, errno = tr.r.call(wire2.Req{Op: wire2.OCreate, Parent: tr.dir, Name: "f", Mode: 0o644, NewIno: ino}); errno != 0 {
		return nil, errno
	}
	tr.ino, tr.ver = r.Inode.Ino, r.Inode.Ver
	tr.vers, tr.chunks = map[uint64][]byte{tr.ver: {}}, map[string][]byte{}
	for _, w := range tr.w {
		w.has()
		w.c.setParent(tr.dir, 1)
		w.c.setParent(tr.ino, tr.dir)
		w.c.putInode(r.Inode)
		w.c.settle(r.Stamp) // it has heard of the file before it does anything
		w.fd, _ = w.c.file(tr.ino)
		if tr.open {
			w.fd.mu.Lock() // the mount looks at its files meanwhile
			w.fd.writers = 1
			w.fd.mu.Unlock()
		}
		w.fd.observe(r.Inode)
	}
	defer func() {
		for _, w := range tr.w {
			w.l.begin(0, false)
			w.c.dropFile(tr.ino)
		}
	}()
	for i, s := range steps {
		n, err := tr.step(i, s)
		reqs = append(reqs, n)
		if err == nil && s.failAt > 0 && s.refused { // what it left behind
			_, err = tr.step(-1, step{who: s.who, do: "read", n: 1 << 30})
		}
		if err != nil {
			return reqs, fmt.Errorf("step %d, %v: %w", i+1, s, err)
		}
	}
	// the service answers again: everything gets into the file, and all see it
	for i := range tr.w {
		tr.slow = true
		for end := time.Now().Add(slowest); tr.slow; {
			if _, err := tr.step(-1, step{who: i, do: "save"}); err != nil {
				return reqs, fmt.Errorf("the last save of %c: %w", 'A'+i, err)
			}
			if tr.slow && time.Now().After(end) {
				return reqs, fmt.Errorf("the last save of %c does not end", 'A'+i)
			}
		}
	}
	for i, w := range tr.w {
		var got []byte
		for try := 0; ; try++ {
			if got, err = w.all(); err == nil && bytes.Equal(got, tr.vers[tr.ver]) {
				break
			}
			if try == 400 {
				delete(tr.vers, tr.ver) // it may be what the steps should have made of it
				if ver, has, e := tr.saved(); e == nil && err == nil && ver == w.ver() && !bytes.Equal(got, has) {
					return reqs, fmt.Errorf("in the end %c reads version %d: %s: %w", 'A'+i, ver, diff(got, has), errUnlike)
				}
				return reqs, fmt.Errorf("in the end %c reads %v, %s", 'A'+i, err, diff(got, tr.vers[tr.ver]))
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	return reqs, nil
}

func (w *writer) all() ([]byte, error) {
	in, errno := w.c.getattr(w.fd.ino, true)
	if errno != 0 {
		return nil, errno
	}
	w.fd.observe(in)
	return w.read(0, 1<<40)
}

// read reads in pieces, as the kernel does. The other's save may be heard of
// between two of them: then all are read again.
func (w *writer) read(off, n int64) ([]byte, error) {
	buf := make([]byte, 128<<10)
	for {
		var out []byte
		var ver uint64
		for at := off; at < off+n; {
			k, err := w.fd.read(buf[:min(off+n-at, int64(len(buf)))], at)
			if err != nil {
				return out, err
			}
			if at == off {
				ver = w.ver()
			}
			if k == 0 {
				break
			}
			out = append(out, buf[:k]...)
			at += int64(k)
		}
		if w.ver() == ver {
			return out, nil
		}
	}
}

func (w *writer) ver() uint64 {
	w.fd.mu.Lock()
	defer w.fd.mu.Unlock()
	return w.fd.ver
}

// notIn is what of cs is in no version yet.
func notIn(cs []change) []change {
	out := cs[:0:0]
	for _, c := range cs {
		if c.in == 0 {
			out = append(out, c)
		}
	}
	return out
}

func (tr *truth) step(i int, s step) (int, error) {
	w := tr.w[s.who]
	before := tr.vers[tr.ver]
	var data []byte
	if s.do == "write" || s.do == "append" {
		data = bytes.Repeat([]byte{byte(i*37%251 + 1)}, int(s.n))
	}
	if s.old && s.do == "write" {
		var olds [][]byte
		for v := range tr.ver {
			if b := tr.vers[v]; int64(len(b)) > s.off {
				olds = append(olds, b)
			}
		}
		if len(olds) > 0 {
			o := olds[int(s.n)%len(olds)][s.off:]
			data = append([]byte(nil), o[:min(s.n, int64(len(o)))]...)
		}
	}
	var err error
	var got []byte
	more := false
	if s.do == "truncate" { // else a save just heard of decides whether it cuts anything
		if in, errno := w.c.getattr(w.fd.ino, true); errno == 0 {
			w.fd.observe(in)
		}
	}
	var size int64 // as this mount sees it
	if v, err := tr.view(w); err == nil {
		size = int64(len(v))
	}
	w.fd.mu.Lock()
	w.fd.unkFinal = time.Time{} // no request of an earlier step is still under way
	for _, fl := range w.fd.flights {
		fl.final = time.Time{}
	}
	w.fd.mu.Unlock()
	w.l.begin(s.failAt, s.refused)
	t0 := time.Now()
	switch s.do {
	case "write":
		_, err = w.fd.write(data, s.off)
	case "append":
		_, err = w.fd.appendWrite(data)
	case "truncate":
		err = w.fd.truncate(s.n)
	case "save":
		if s.more {
			data = bytes.Repeat([]byte{byte(i*37%251 + 2)}, 90)
			w.l.during = func() {
				if w.fd.mu.TryLock() { // else an earlier one is asked again
					w.fd.mu.Unlock()
					w.l.during = nil
					if _, e := w.fd.appendWrite(data); e != nil {
						err, data = e, nil
					}
				}
			}
		}
		if errno := w.fd.publish(); errno != 0 && err == nil {
			err = errno
		}
		more = s.more && w.l.during == nil && data != nil
		w.l.during = nil
	case "ask":
		if errno := w.fd.askAgain(); errno != 0 {
			err = errno
		}
	case "read":
		got, err = w.read(s.off, s.n)
	case "lease":
		if tr.leases {
			w.c.requestLease(tr.dir, "test")
			w.c.awaitGrant(tr.dir)
		}
	}
	took := time.Since(t0)
	if s.failAt > 0 { // a piece fetched ahead is refused too: the next read would join that fetch
		w.fetched()
	}
	w.l.mu.Lock()
	reqs, failed, went := w.l.n, w.l.failAt > 0 && w.l.n >= w.l.failAt, w.l.sent
	w.l.mu.Unlock()
	w.l.begin(0, false)
	if tr.slow = err != nil && !failed; tr.slow && took < w.c.cfg.ReqTimeout/2 {
		return reqs, fmt.Errorf("fails although nothing failed: %v", err)
	}

	// what the service has now. The client goes on saving by itself (openPublisher):
	// what is unsaved is asked first, else it could be saved between the two.
	unsaved := w.unsaved()
	ver, now, serr := tr.saved()
	if serr != nil {
		return reqs, serr
	}
	fresh := ver != tr.ver
	tr.ver, tr.vers[ver] = ver, now
	if more { // the others are appends too; whether it is saved with them is open
		if s.do == "save" && err == nil && bytes.Equal(now, play(before, notIn(w.pending))) {
			w.has(change{kind: 'a', data: data})
			return reqs, nil
		}
		w.pending = append(w.pending, change{kind: 'a', data: data})
	}
	todo := notIn(w.pending) // what a save has to bring
	saves := s.do == "save"
	if n := len(w.pending); n > 0 {
		// a write and an append may go beside what is unsaved of the other kind,
		// else that is saved before them, like everything a truncate finds
		first := fresh && bytes.Equal(now, play(before, todo))
		switch appends, others := w.pending[n-1].kind == 'a', w.pending[0].kind != 'a'; s.do {
		case "write":
			saves = appends && first
		case "append":
			saves = others && first
		case "truncate":
			saves = appends && s.n != size // else it changes nothing
		}
	}
	in := w.settle(went, tr.vers)
	if saves && err == nil {
		if want := play(before, todo); !bytes.Equal(now, want) {
			return reqs, fmt.Errorf("reported as saved, but the file is not what it is to be: %s", diff(now, want))
		}
		w.has()
		if s.do == "save" {
			return reqs, nil
		}
		before, todo = now, nil
	}
	if err != nil && len(todo) > 0 && !unsaved { // saved, then something else failed
		if want := play(before, todo); !bytes.Equal(now, want) {
			return reqs, fmt.Errorf("(%v) nothing is unsaved, but the file is not what it is to be: %s", err, diff(now, want))
		}
		w.has()
		return reqs, nil
	}
	if fresh && !bytes.Equal(now, play(before, in)) {
		// a save that failed got there after all, or an append without an
		// answer was asked again: then the changes up to one of them are in
		k := -1
		for j := len(todo); j >= 0 && k < 0; j-- {
			if bytes.Equal(now, play(before, todo[:j])) && (j == len(todo) || todo[j].kind == 'a') {
				k = j
			}
		}
		if k < 0 {
			return reqs, fmt.Errorf("(%v) the file is neither as before nor as saved: %s", err, diff(now, play(before, todo)))
		}
		for j, n := 0, 0; n < k; j++ {
			if w.pending[j].in == 0 {
				w.pending[j].in, n = ver, n+1
			}
		}
	}
	if err != nil {
		return reqs, nil
	}
	view, verr := tr.view(w)
	if verr != nil && s.do != "lease" {
		return reqs, verr
	}
	switch s.do {
	case "write":
		w.add(change{kind: 'w', off: s.off, data: data})
	case "append":
		w.add(change{kind: 'a', data: data})
	case "truncate":
		if s.n == int64(len(view)) {
			break
		}
		cut := s.n < int64(len(view))
		for _, c := range w.pending {
			cut = cut || c.kind == 'c'
		}
		if cut {
			w.add(change{kind: 'c', off: s.n})
		} else {
			w.add(change{kind: 'e', off: s.n})
		}
	case "read":
		want := view[min(s.off, int64(len(view))):min(s.off+s.n, int64(len(view)))]
		if !bytes.Equal(got, want) {
			return reqs, fmt.Errorf("reads what is neither saved nor its own: %s", diff(got, want))
		}
	}
	return reqs, nil
}

func randomSteps(r *rand.Rand, n int, leases bool) []step {
	spot := func() int64 { // near the places where something changes
		p := []int64{0, 0, 100, 3000, wire2.InlineMax, cs / 2, cs, 2 * cs, 3 * cs}[r.Intn(9)]
		return max(0, p+[]int64{0, 0, -50, 50, 700, -700}[r.Intn(6)])
	}
	few := []int64{spot(), spot(), spot()}
	at := func() int64 { // both mounts at the same ones, mostly
		if k := r.Intn(4); k < len(few) {
			return few[k]
		}
		return spot()
	}
	var out []step
	size := int64(3*cs + 5000)
	inside := r.Intn(3) == 0 // changes inside a longer file, which stays one of several chunks
	if inside {
		out = []step{{do: "write", n: size}, {do: "save"}, {who: 1, do: "read", n: 1 << 30}}
	}
	for range n {
		if r.Intn(8) == 0 { // an answer is lost, and the other mount saves the same bytes, or cuts the file
			a, off, n := r.Intn(2), at(), []int64{1, 60, 5000, cs + 100}[r.Intn(4)]
			if inside {
				n = min(n, size-off)
			}
			change := step{who: a, do: "write", off: off, n: n}
			if r.Intn(4) == 0 {
				change = step{who: a, do: "truncate", n: size + int64(r.Intn(3))*cs/2} // longer, mostly
			}
			out = append(out, change, step{who: a, do: "save", failAt: 1 + r.Intn(3), refused: r.Intn(3) == 0},
				step{who: 1 - a, do: "read", n: 1 << 30})
			if r.Intn(3) == 0 { // the first one goes on, and hears of its save before the other changes anything
				out = append(out, step{who: a, do: "write", off: at(), n: 60}, step{who: a, do: "ask"})
			}
			if cut := at(); r.Intn(3) > 0 {
				out = append(out, step{who: 1 - a, do: "write", off: off, n: n, old: r.Intn(3) == 0})
			} else if inside {
				out = append(out, step{who: 1 - a, do: "truncate", n: max(cut, cs+100)})
			} else {
				out = append(out, step{who: 1 - a, do: "truncate", n: cut})
			}
			out = append(out, step{who: 1 - a, do: "save"})
			if off := at(); r.Intn(4) == 0 { // to the end: uploaded ahead
				out = append(out, step{who: a, do: "write", off: off, n: size - off})
			} else if r.Intn(2) == 0 {
				out = append(out, step{who: a, do: "write", off: off, n: 60})
			}
			if leases && r.Intn(3) == 0 {
				out = append(out, step{who: a, do: "lease"})
			}
			out = append(out, step{who: a, do: "save"})
		}
		if leases && r.Intn(8) == 0 { // a mount with changes on an older version gets the lease
			a, off, other, n := r.Intn(2), at(), at(), []int64{60, 5000, cs + 100}[r.Intn(3)]
			switch k := r.Intn(3); {
			case k == 0 && !inside:
				out = append(out, step{who: a, do: "append", n: 5000}, step{who: a, do: "truncate"})
			case k == 1:
				out = append(out, step{who: a, do: "truncate", n: max(at(), cs+100)})
			}
			out = append(out, step{who: 1 - a, do: "write", off: other, n: min(n, size-other)}, step{who: 1 - a, do: "save"},
				step{who: a, do: "write", off: off, n: min(n, size-off)}, step{who: a, do: "lease"}, step{who: a, do: "save"})
		}
		if r.Intn(5) == 0 { // one writes in place and appends by turns, and the other appends meanwhile
			a := r.Intn(2)
			for k, n := r.Intn(2), 2+r.Intn(3); n > 0; k, n = k+1, n-1 {
				if k%2 == 0 {
					out = append(out, step{who: a, do: "write", off: at(), n: []int64{60, 5000}[r.Intn(2)]})
				} else {
					out = append(out, step{who: a, do: "append", n: []int64{70, 5000, appendChunkMax - 90}[r.Intn(3)]})
				}
			}
			if r.Intn(3) > 0 {
				out = append(out, step{who: 1 - a, do: "append", n: 70}, step{who: 1 - a, do: "save"})
			}
			if r.Intn(3) == 0 {
				out = append(out, step{who: a, do: "read", n: 1 << 30})
			}
			s := step{who: a, do: "save"}
			if r.Intn(4) == 0 {
				s.failAt, s.refused = 1+r.Intn(2), r.Intn(2) == 0
			}
			out = append(out, s)
		}
		s := step{who: r.Intn(2)}
		switch k := r.Intn(21); {
		case k < 6:
			s.do, s.off, s.n = "write", at(), []int64{1, 60, 200, 5000, cs, cs + 100}[r.Intn(6)]
			s.old = r.Intn(4) == 0
			if inside {
				s.n = min(s.n, size-s.off)
			}
		case k < 8 || k < 9 && !inside:
			s.do, s.n = "append", []int64{70, 5000, appendChunkMax + 500}[r.Intn(3)]
		case k < 10 || k < 12 && !inside:
			s.do, s.n = "truncate", at()
			if inside {
				s.n = max(s.n, cs+100)
			}
		case k < 18:
			s.do, s.more = "save", r.Intn(4) == 0
		case k < 20 || !leases:
			s.do, s.off, s.n = "read", 0, 1<<30
			if r.Intn(2) == 0 {
				s.off, s.n = at(), 300
			}
		default:
			s.do = "lease"
		}
		if r.Intn(8) == 0 {
			s.failAt, s.refused = 1+r.Intn(4), r.Intn(2) == 0
		}
		out = append(out, s)
	}
	return out
}

// kind is what went wrong in err, without the step and the numbers.
func kind(err error) string {
	for errors.Unwrap(err) != nil {
		err = errors.Unwrap(err)
	}
	return strings.Map(func(r rune) rune {
		if r >= '0' && r <= '9' {
			return -1
		}
		return r
	}, strings.SplitN(err.Error(), ";", 2)[0])
}

// least takes out of steps, which fail with err, whatever they fail without.
func (tr *truth) least(steps []step, err error) []step {
	for again := true; again; {
		again = false
		for i := len(steps) - 1; i >= 0; i-- {
			less := append(append([]step(nil), steps[:i]...), steps[i+1:]...)
			if _, e := tr.order(less); e != nil && kind(e) == kind(err) {
				steps, again = less, true
				continue
			}
			if steps[i].failAt > 0 || steps[i].more {
				less = append([]step(nil), steps...)
				less[i].failAt, less[i].more = 0, false
				if _, e := tr.order(less); e != nil && kind(e) == kind(err) {
					steps, again = less, true
				}
			}
		}
	}
	return steps
}

// report is how steps fail, cut down to what they fail with.
func (tr *truth) report(steps []step, err error) string {
	few := tr.least(steps, err)
	_, ferr := tr.order(few)
	out := fmt.Sprintf("whole chunks %v, open %v: %v", tr.w[0].c.noMerge.Load(), tr.open, ferr)
	for _, s := range few {
		out += "\n    " + s.String()
	}
	return out + fmt.Sprintf("\n  first seen as: %v", err)
}

func TestSavesOfTwoMountsAgainstTheTruth(t *testing.T) {
	seeds, first := 7, 1
	if raceOn {
		seeds = 2
	}
	if v, err := strconv.Atoi(os.Getenv("SFS_TRUTH_SEEDS")); err == nil {
		seeds = v
	}
	if v, err := strconv.Atoi(os.Getenv("SFS_TRUTH_FIRST")); err == nil {
		first = v
	}
	for seed := first; seed < first+seeds; seed++ {
		for _, leases := range []bool{false, true} {
			if raceOn && leases != (seed%2 == 0) {
				continue
			}
			t.Run(fmt.Sprintf("%d, leases %v", seed, leases), func(t *testing.T) {
				tr := newTruth(t, leases)
				tr.open = seed/2%2 == 0
				for _, w := range tr.w {
					w.c.noMerge.Store(seed%2 == 0)
					w.c.noTails.Store(seed%8 == 7)
				}
				r := rand.New(rand.NewSource(int64(seed)))
				steps := randomSteps(r, 6+r.Intn(8), leases)
				reqs, err := tr.order(steps)
				if err != nil {
					t.Fatal(tr.report(steps, err))
				}
				for i, n := range reqs { // the same again, and each request of it fails once
					seen := map[string]bool{}
					for k := 1; k <= n; k++ {
						for _, refused := range []bool{true, false} {
							with := append([]step(nil), steps...) // in place of a failure it may have had
							with[i].failAt, with[i].refused = k, refused
							if _, err := tr.order(with); err != nil && !seen[kind(err)] {
								seen[kind(err)] = true
								t.Error(tr.report(with, err))
							}
						}
					}
				}
			})
		}
	}
}

// A mount hears that its save is in the file, which the other mount has cut
// meanwhile, while it has written more. It must not see what was cut off.
func TestACutIsSeenByAMountWithUnsavedBytes(t *testing.T) {
	tr := newTruth(t, false)
	if _, err := tr.run([]step{
		{do: "write", n: 3*cs + 5000}, {do: "save"},
		{do: "truncate", n: cs + 100}, {who: 1, do: "write", off: 2300, n: 1}, {do: "save"},
		{who: 1, do: "save", failAt: 1},
		{who: 1, do: "write", off: 150, n: 60}, {who: 1, do: "save", failAt: 2, refused: true},
	}); err != nil {
		t.Error(err)
	}
}
