package nodefsrelay

import (
	"encoding/binary"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/nodefswire"
	"golang.org/x/sys/unix"
)

// readEnds keeps an empty answer to a READ from giving the kernel a wrong
// size of the file.
//
// The kernel opens a file that another guest made shorter with the size it
// had before, and a program that reads without asking for the size goes by
// that. The kernel reads ahead, with several READs out at once: one that
// ends at the file's end, whose short answer sets the size, and some that
// begin past it, whose answers are empty. If the kernel takes an empty one
// first, it puts the size where that READ began and ignores the short
// answer, because it asked for it before the size changed. The program then
// reads zeros from the file's end up to there.
//
// Which it takes first is not in the relay's hands: the server answers in
// any order, a worker may hold a READ that it has not noted yet, and the
// answer to a READ that a program waits for counts when that program runs
// again. So an empty answer to a READ of several pages, which is always
// read-ahead, goes to the kernel as an error. No program sees that. The
// kernel sets no size, and reads such a page again, alone, once a program
// gets to it, which is only if the file ends right there.
//
// An empty answer to a READ of one page may be what a program waits for, so
// it stays as it is, and only waits, here: until the READs of the file that
// begin before it and are out are answered, and endWait more; then once more
// for those that are out by then. Each of them is answered, across a
// reconnect too, if only with an error (its program was killed), or the
// mount ends. A worker or a program that does not run for longer than
// endWait can still lose this one.
type readEnds struct {
	ahead uint64 // the smallest READ that is certainly read-ahead (aheadSize)
	mu    sync.Mutex
	out   map[uint64]*readSent // READs whose answer the kernel does not have, by unique
	held  []*readSent          // those of them whose answer waits for others
	send  func([]byte)         // gives the kernel an answer that waited
}

type readSent struct {
	unique, node, off, size uint64
	answer                  []byte
	before                  []*readSent // what the answer waits for
	looked                  bool        // it waited for the second time, or need not
}

const (
	readInLen     = nodefswire.FuseInHeaderLen + 40 // fuse_in_header, fuse_read_in
	readLockOwner = 1 << 1                          // FUSE_READ_LOCKOWNER
	endWait       = 10 * time.Millisecond
)

// aheadSize is the smallest READ that is certainly read-ahead: our guests'
// kernel, 6.8, reads a page that a program waits for alone, and so do the
// stock ones looked at, up to 7.3. The one after that can read several, so
// from 7 on no READ counts as such.
func aheadSize() uint64 {
	var u unix.Utsname
	if unix.Uname(&u) == nil {
		major, _, _ := strings.Cut(unix.ByteSliceToString(u.Release[:]), ".")
		if n, err := strconv.Atoi(major); err == nil && n < 7 {
			return uint64(os.Getpagesize()) + 1
		}
	}
	return ^uint64(0)
}

// note records request msg if it is a READ for the page cache, before it is
// sent. Direct I/O names its lock owner; its answers set no size.
func (o *readEnds) note(msg []byte) {
	if len(msg) < readInLen || binary.LittleEndian.Uint32(msg[4:]) != opRead {
		return
	}
	in := msg[nodefswire.FuseInHeaderLen:]
	if binary.LittleEndian.Uint32(in[20:])&readLockOwner != 0 {
		return
	}
	r := &readSent{
		unique: binary.LittleEndian.Uint64(msg[8:]), node: binary.LittleEndian.Uint64(msg[16:]),
		off: binary.LittleEndian.Uint64(in[8:]), size: uint64(binary.LittleEndian.Uint32(in[16:])),
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.out == nil {
		o.out = map[uint64]*readSent{}
	}
	o.out[r.unique] = r
}

// take returns what the kernel gets now for answer p: p, an error, or
// nothing yet.
func (o *readEnds) take(p []byte) []byte {
	if len(p) != nodefswire.FuseOutHeaderLen || binary.LittleEndian.Uint32(p[4:]) != 0 {
		return p
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	h := o.out[binary.LittleEndian.Uint64(p[8:])]
	if h == nil {
		return p
	}
	if h.size >= o.ahead {
		return eioReply(p)
	}
	h.answer = slices.Clone(p)
	if !o.waits(h) {
		o.release(h)
	}
	return nil
}

// waits lets h wait for the READs of its file that are out and begin before
// it, if there are any.
func (o *readEnds) waits(h *readSent) bool {
	for _, q := range o.out {
		if q.node == h.node && q.off < h.off {
			h.before = append(h.before, q)
		}
	}
	if len(h.before) == 0 {
		return false
	}
	o.held = append(o.held, h)
	return true
}

// release gives the kernel h's answer after endWait, or lets it wait again
// for READs that came up meanwhile. That once only, or a program that reads
// the file over and over could keep it here.
func (o *readEnds) release(h *readSent) {
	time.AfterFunc(endWait, func() {
		o.mu.Lock()
		defer o.mu.Unlock()
		if o.out[h.unique] != h {
			return
		}
		if !h.looked {
			h.looked = true
			if o.waits(h) {
				return
			}
		}
		o.send(h.answer) // under mu: after drop the device may be closed
		o.done(h)
	})
}

// answered says that the kernel has answer p.
func (o *readEnds) answered(p []byte) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if r := o.out[binary.LittleEndian.Uint64(p[8:])]; r != nil {
		o.done(r)
	}
}

func (o *readEnds) done(r *readSent) {
	delete(o.out, r.unique)
	if r.answer != nil {
		// The kernel knows that the file ends at r or before: the empty
		// answers behind r set no size now, in whatever order they go.
		for _, h := range o.out {
			if h.node == r.node && h.off > r.off {
				h.before, h.looked = nil, true
			}
		}
	}
	o.held = slices.DeleteFunc(o.held, func(h *readSent) bool {
		h.before = slices.DeleteFunc(h.before, func(q *readSent) bool { return q == r })
		if len(h.before) > 0 {
			return false
		}
		o.release(h)
		return true
	})
}

// drop forgets everything: the mount is gone.
func (o *readEnds) drop() {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.out, o.held = nil, nil
}
