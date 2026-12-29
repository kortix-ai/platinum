package nodefsrelay

import (
	"encoding/binary"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/nodefswire"
	"golang.org/x/sys/unix"
)

// readOrder hands the kernel the answers to a file's READs in an order that
// leaves it with the right size.
//
// The kernel opens a file that another guest made shorter with the size it
// had before, and a program that reads without asking for the size goes by
// that. The kernel reads ahead, with several READs out at once: one that
// ends at the file's end, whose short answer sets the size, and some that
// begin past it, whose answers are empty. If an empty one comes first, the
// kernel puts the size where that READ began and ignores the short answer,
// because it asked for it before the size changed. The program then reads
// zeros from the file's end up to there. The server answers in any order, so
// an empty answer waits here for the READs of the same file that begin
// before it.
//
// It waits only for those the kernel had asked for when it came, so later
// READs never keep it. There is no time limit, because after one the zeros
// would be back: each READ is answered, across a reconnect too, if only with
// an error (its program was killed), or the mount ends. What waits is a
// request of the kernel's read-ahead, whose number the kernel bounds.
type readOrder struct {
	// seen has the last requests noted, each in the slot of its number. The
	// kernel numbers them in the order it hands them out, two apart.
	seen [1024]atomic.Uint64

	mu    sync.Mutex
	asked uint64               // READs noted
	out   map[uint64]*readSent // those whose answer the kernel does not have, by unique
	held  int                  // how many of them have an empty answer waiting

	due [][]byte // next's result; only readLoop calls it
}

type readSent struct {
	node, off, n uint64
	empty        []byte // its answer, waiting
	upTo         uint64 // for READs noted up to this one
}

const (
	readInLen = nodefswire.FuseInHeaderLen + 40 // fuse_in_header, fuse_read_in

	// noteWait bounds how long settle waits.
	noteWait = 100 * time.Millisecond
)

// note records request msg, before anything else is done with it. An answer
// to direct I/O does not touch the size, so such a READ is left alone.
func (o *readOrder) note(msg []byte) {
	if len(msg) < nodefswire.FuseInHeaderLen {
		return
	}
	unique := binary.LittleEndian.Uint64(msg[8:])
	in := msg[nodefswire.FuseInHeaderLen:]
	if binary.LittleEndian.Uint32(msg[4:]) == opRead && len(msg) >= readInLen && binary.LittleEndian.Uint32(in[32:])&unix.O_DIRECT == 0 {
		o.mu.Lock()
		if o.out == nil {
			o.out = map[uint64]*readSent{}
		}
		o.asked++
		o.out[unique] = &readSent{node: binary.LittleEndian.Uint64(msg[16:]), off: binary.LittleEndian.Uint64(in[8:]), n: o.asked}
		o.mu.Unlock()
	}
	if unique%2 == 0 { // odd: an INTERRUPT, with the number of its request
		o.slot(unique).Store(unique)
	}
}

func (o *readOrder) slot(unique uint64) *atomic.Uint64 { return &o.seen[unique/2%uint64(len(o.seen))] }

// settle waits until the requests before unique are noted: several workers
// read them, and one may have an earlier READ in hand. A request the kernel
// took back before a worker read it (its program was killed) never comes, so
// the wait is bounded, and over that one it happens once.
func (o *readOrder) settle(unique uint64) {
	var end time.Time
	for u := unique - 2; u > 0 && u < unique && unique-u < 2*uint64(len(o.seen)); u -= 2 {
		for o.slot(u).Load() < u {
			if end.IsZero() {
				end = time.Now().Add(noteWait)
			} else if time.Now().After(end) {
				o.slot(u).Store(u)
				break
			}
			time.Sleep(20 * time.Microsecond)
		}
	}
}

// next takes answer p and returns what the kernel gets now, in order: p, or
// nothing if it has to wait, and then the answers that waited for p.
func (o *readOrder) next(p []byte) [][]byte {
	unique := binary.LittleEndian.Uint64(p[8:])
	o.mu.Lock()
	defer o.mu.Unlock()
	o.due = append(o.due[:0], p)
	r := o.out[unique]
	if r == nil {
		return o.due
	}
	if len(p) == nodefswire.FuseOutHeaderLen && binary.LittleEndian.Uint32(p[4:]) == 0 {
		o.mu.Unlock()
		o.settle(unique)
		o.mu.Lock()
		if r.upTo = o.asked; o.waits(r) {
			r.empty = append([]byte(nil), p...)
			o.held++
			return nil
		}
	}
	delete(o.out, unique)
	for more := o.held > 0; more; {
		more = false
		for u, q := range o.out {
			if q.empty != nil && !o.waits(q) {
				o.due = append(o.due, q.empty)
				delete(o.out, u)
				o.held--
				more = true
			}
		}
	}
	return o.due
}

// waits says whether a READ that r's answer waits for has none yet. mu is held.
func (o *readOrder) waits(r *readSent) bool {
	for _, q := range o.out {
		if q.node == r.node && q.off < r.off && q.n <= r.upTo {
			return true
		}
	}
	return false
}

// drop forgets everything: the mount is gone.
func (o *readOrder) drop() {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.out, o.held, o.due = nil, 0, nil
}
