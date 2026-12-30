package nodefsrelay

// Small writes (nodefswire.FeatureWriteBehind).
//
// A program that writes a file in small pieces (4 KiB is what head, most
// shells and many libraries use) makes a WRITE per piece, and the guest
// kernel waits for each: a round trip to the host per 4 KiB. The relay
// answers such a WRITE itself if it goes on where the handle's last one
// ended, sends it, and joins the ones that follow it
// in the file into one WRITE until the first is answered. So one WRITE of a
// handle is at the server at any time, the next one grows meanwhile, and
// nothing waits for a timer: a write is on its way at once, or as soon as
// the one before it is done.
//
// The first write of a handle, and one anywhere else in the file, waits for
// the server as ever: a program that writes once, or here and there (a
// database), gains nothing here and learns of a failure from the write.
//
// The kernel's own writeback cache is not used: with it the guest would
// stop believing the server about file sizes, and a file another client
// changes would be read wrong.
//
// What others see is what they saw before:
//
//   - one handle of a file at a time has writes answered here, so writes
//     through two handles land in the order they were made;
//   - every other request of this guest that could tell (all but the ones
//     in writeFree) first waits until the writes it could tell about are
//     answered by the server: those of its own file for a request on an
//     open file, every one for the rest. So fsync, close, a lock or an
//     unlock, a rename and a stat come after the writes made before them,
//     and a read of the file sees them (most are in the page cache);
//   - another guest or host is promised a file's bytes once it is closed
//     or fsynced, or its lock released: the same requests.
//
// A write that fails at the server after the guest was told it went well
// (no space, over quota, a lost file) is reported as on NFS, or as a local
// file system reports a failed writeback: every later write, fsync and
// close of that handle fails with the error (writeErr), and the guest's
// cached pages and size of the file are dropped, since they hold bytes the
// file does not. Nothing is answered here for wbOff after that, so a full
// volume is reported by the write that meets it.
//
// Writes lost with the guest itself are at most the ones not yet sent, as
// in any kernel's page cache; fsync covers them as before.
//
// A lost connection changes nothing: the WRITEs are requests like any
// other, kept until the server acknowledges them and sent again in order.

import (
	"encoding/binary"
	"fmt"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/nodefswire"
	"golang.org/x/sys/unix"
)

const (
	opRead    = 15
	opWrite   = 16
	opRelease = 18
	opFsync   = 20
	opSetattr = 4
	opOpen    = 14

	writeHdr = nodefswire.FuseInHeaderLen + 40 // fuse_in_header, fuse_write_in

	// wbMax is the largest WRITE the relay makes, and wbSmall the largest
	// it answers: a bigger one costs one round trip for many bytes already.
	wbMax   = 128 << 10
	wbSmall = 64 << 10
	// wbFiles bounds the handles with writes out, and with them the memory
	// (two wbMax buffers each). More writers wait for the server.
	wbFiles = 32
	wbEnds  = 1024 // writeBehind.ends
	wbOff   = 30 * time.Second
)

type writeBehind struct {
	on atomic.Bool // the server takes them (WelcomeMsg.WriteBehind)

	mu     sync.Mutex
	cond   *sync.Cond // a WRITE was answered, or the relay stopped
	runs   map[uint64]*writeRun
	errs   map[uint64]writeErr // by handle, until its RELEASE
	fail   map[uint64]syscall.Errno
	ends   map[uint64]uint64 // where each handle's last small write ended
	seeds  map[uint64]seed   // the WRITE that set an end, until it is answered
	inval  map[uint64]uint64 // nodes whose pages must be dropped, by igen (invalidator)
	igen   uint64
	unique uint64
	off    time.Time // answer nothing before
	ready  []*writeRun
	kick   chan struct{}
	ikick  chan struct{} // inval grew

	taken, sent atomic.Uint64
	dropped     atomic.Uint64 // inval delivered to the kernel
}

// seed is a WRITE sent to the server whose end was recorded in ends: if it
// fails or is cut short, the next write there is not where the file goes on.
type seed struct {
	fh   uint64
	size uint32
}

// writeRun is a handle's writes the server has not answered: out, the WRITE
// at the server (or about to be sent), and next, the one growing.
type writeRun struct {
	fh, node uint64
	out      uint64 // its unique; 0 = none
	cur      []byte // its message
	rest     []byte // what the server left of cur: the next to send
	next     []byte // a whole WRITE message; nil = none
	end      uint64 // the offset after the last write taken into the run
}

type writeErr struct {
	node  uint64
	errno syscall.Errno
}

func (w *writeBehind) init() {
	w.cond = sync.NewCond(&w.mu)
	w.runs = map[uint64]*writeRun{}
	w.errs = map[uint64]writeErr{}
	w.fail = map[uint64]syscall.Errno{}
	w.ends = map[uint64]uint64{}
	w.seeds = map[uint64]seed{}
	w.inval = map[uint64]uint64{}
	w.kick = make(chan struct{}, 1)
	w.ikick = make(chan struct{}, 1)
}

// wake lets every waiter see that the relay stopped.
func (w *writeBehind) wake() {
	w.mu.Lock()
	w.cond.Broadcast()
	w.mu.Unlock()
}

// writeLocally takes WRITE msg and answers the kernel if it may. msg is
// the caller's again when it returns.
func (r *Relay) writeLocally(msg []byte) bool {
	if len(msg) <= writeHdr || binary.LittleEndian.Uint32(msg[4:]) != opWrite {
		return false
	}
	w := &r.wb
	in := msg[nodefswire.FuseInHeaderLen:]
	fh, off := binary.LittleEndian.Uint64(in), binary.LittleEndian.Uint64(in[8:])
	size, flags, open := binary.LittleEndian.Uint32(in[16:]), binary.LittleEndian.Uint32(in[20:]), binary.LittleEndian.Uint32(in[32:])
	node, unique := binary.LittleEndian.Uint64(msg[16:]), binary.LittleEndian.Uint64(msg[8:])

	w.mu.Lock()
	if e, ok := w.errs[fh]; ok {
		w.mu.Unlock()
		r.answer(unique, e.errno, nil)
		return true
	}
	// flags: a write of mapped pages (FUSE_WRITE_CACHE) is the kernel's own
	// writeback, one for a lock owner or one that must clear a set-user-ID
	// bit asks the server for more than the bytes. Appends land where the
	// host says; O_DIRECT and O_SYNC writers asked to wait.
	if !w.on.Load() || size > wbSmall || int(size) != len(msg)-writeHdr || flags != 0 ||
		open&(syscall.O_APPEND|unix.O_DIRECT|unix.O_SYNC|unix.O_DSYNC) != 0 ||
		(!w.off.IsZero() && time.Now().Before(w.off)) {
		delete(w.ends, fh) // it moves the file on where nothing here looks
		w.mu.Unlock()
		return false
	}
	// Another handle's writes to the file are still out: this one must land
	// after them, so it waits for the server as ever (writeBarrier).
	for _, x := range w.runs {
		if x.node == node && x.fh != fh {
			w.mu.Unlock()
			return false
		}
	}
	run := w.runs[fh]
	if end, ok := w.ends[fh]; run == nil && (!ok || end != off) {
		// The first of them, or elsewhere in the file: the writer waits.
		w.seed(fh, unique, off, size)
		w.mu.Unlock()
		return false
	}
	for {
		// The kernel may hold older bytes where this one wrote: the server
		// answers it (ownwrites_linux.go). A READ asked for from here on
		// waits for the run (writeBarrier), so it brings none.
		older := !r.own.takes(node, off, size)
		if run == nil && !older {
			if len(w.runs) >= wbFiles {
				w.mu.Unlock()
				return false
			}
			run = &writeRun{fh: fh, node: node}
			w.runs[fh] = run
			break
		}
		if older || off != run.end {
			// Elsewhere in the file while the handle's writes are out: it
			// waits for them, and then for the server as the first of a
			// handle does, so a failure is told by the write that met it.
			for w.runs[fh] != nil && !r.stopped() {
				w.cond.Wait()
			}
			if e, ok := w.errs[fh]; ok {
				w.mu.Unlock()
				r.answer(unique, e.errno, nil)
				return true
			}
			w.seed(fh, unique, off, size)
			w.mu.Unlock()
			return false
		}
		if run.next == nil || len(run.next)+int(size) <= writeHdr+wbMax {
			break
		}
		// Full: after the one out.
		if r.stopped() {
			w.mu.Unlock()
			return false
		}
		w.cond.Wait()
		if e, ok := w.errs[fh]; ok {
			w.mu.Unlock()
			r.answer(unique, e.errno, nil)
			return true
		}
		run = w.runs[fh]
	}
	if run.next == nil {
		run.next = append(wbBuf(), msg...)
	} else {
		run.next = append(run.next, msg[writeHdr:]...)
		n := uint32(len(run.next))
		binary.LittleEndian.PutUint32(run.next, n)
		binary.LittleEndian.PutUint32(run.next[nodefswire.FuseInHeaderLen+16:], n-writeHdr)
	}
	run.end = off + uint64(size)
	var first []byte
	if run.out == 0 {
		first = w.take(run)
	}
	w.ends[fh] = run.end
	w.mu.Unlock()
	w.taken.Add(1)
	r.sizes.wrote(node, off+uint64(size))
	var out [8]byte // fuse_write_out
	binary.LittleEndian.PutUint32(out[:], size)
	r.answer(unique, 0, out[:])
	if first != nil {
		r.send(first)
	}
	return true
}

// writeEnd is the offset after WRITE m's last byte.
func writeEnd(m []byte) uint64 {
	in := m[nodefswire.FuseInHeaderLen:]
	return binary.LittleEndian.Uint64(in[8:]) + uint64(binary.LittleEndian.Uint32(in[16:]))
}

// seed records where a WRITE the server answers itself ends, so the next
// one there may be taken here. mu held.
func (w *writeBehind) seed(fh, unique, off uint64, size uint32) {
	if len(w.ends) >= wbEnds {
		clear(w.ends)
	}
	if len(w.seeds) >= wbEnds {
		clear(w.seeds) // their ends stay: a lost seed only keeps a bad end
		clear(w.ends)  // so they go too
	}
	w.ends[fh] = off + uint64(size)
	w.seeds[unique] = seed{fh: fh, size: size}
}

// take makes run's next WRITE the one out, for the caller to send. mu held.
func (w *writeBehind) take(run *writeRun) []byte {
	m := run.next
	if run.rest != nil {
		m, run.rest = run.rest, nil
	} else {
		run.next = nil
	}
	w.unique += 2
	run.out = w.unique | nodefswire.WriteBehindUnique
	run.cur = m
	binary.LittleEndian.PutUint64(m[8:], run.out)
	w.sent.Add(1)
	return m
}

// writeRest is WRITE m without its first n bytes.
func writeRest(m []byte, n int) []byte {
	b := append(append(make([]byte, 0, len(m)-n), m[:writeHdr]...), m[writeHdr+n:]...)
	in := b[nodefswire.FuseInHeaderLen:]
	binary.LittleEndian.PutUint32(b, uint32(len(b)))
	binary.LittleEndian.PutUint64(in[8:], binary.LittleEndian.Uint64(in[8:])+uint64(n))
	binary.LittleEndian.PutUint32(in[16:], uint32(len(b)-writeHdr))
	return b
}

// wbBuf: the buffer is the retained message's afterwards; trim lets go of
// it to the garbage collector.
func wbBuf() []byte { return make([]byte, 0, writeHdr+wbSmall/4) }

// writeReply takes the server's reply to a WRITE the relay made, or puts a
// failed write's error in the reply to the fsync or close that must report
// it (and is then not taken).
func (r *Relay) writeReply(p []byte) bool {
	w := &r.wb
	unique := binary.LittleEndian.Uint64(p[8:])
	w.mu.Lock()
	if unique&nodefswire.WriteBehindUnique == 0 {
		if sd, ok := w.seeds[unique]; ok {
			delete(w.seeds, unique)
			// Failed or cut short: the file does not go on where it said.
			var n uint32
			if len(p) >= nodefswire.FuseOutHeaderLen+4 {
				n = binary.LittleEndian.Uint32(p[nodefswire.FuseOutHeaderLen:])
			}
			if binary.LittleEndian.Uint32(p[4:]) != 0 || n != sd.size {
				delete(w.ends, sd.fh)
			}
		}
		if e, ok := w.fail[unique]; ok {
			delete(w.fail, unique)
			if binary.LittleEndian.Uint32(p[4:]) == 0 {
				binary.LittleEndian.PutUint32(p[4:], uint32(-int32(e)))
			}
		}
		w.mu.Unlock()
		return false
	}
	defer w.mu.Unlock()
	var run *writeRun
	for _, x := range w.runs {
		if x.out == unique {
			run = x
			break
		}
	}
	if run == nil {
		return true
	}
	errno := syscall.Errno(-int32(binary.LittleEndian.Uint32(p[4:])))
	if errno == 0 {
		var n int
		if len(p) >= nodefswire.FuseOutHeaderLen+4 {
			n = int(binary.LittleEndian.Uint32(p[nodefswire.FuseOutHeaderLen:]))
		}
		switch size := len(run.cur) - writeHdr; {
		case n <= 0 || n > size:
			errno = syscall.EIO
		case n < size: // the rest goes again, as a program would; it says why
			run.rest = writeRest(run.cur, n)
		}
	}
	run.out, run.cur = 0, nil
	switch {
	case errno != 0:
		w.errs[run.fh] = writeErr{node: run.node, errno: errno}
		w.off = time.Now().Add(wbOff)
		delete(w.runs, run.fh)
		// Its pages hold bytes the file does not: they must go, so this is
		// not a notification the queue may drop (invalidator).
		w.igen++
		w.inval[run.node] = w.igen
		select {
		case w.ikick <- struct{}{}:
		default:
		}
	case run.next != nil || run.rest != nil:
		// Sent by writeSender: the reader must not wait for the socket.
		w.ready = append(w.ready, run)
		run.out = ^uint64(0)
		select {
		case w.kick <- struct{}{}:
		default:
		}
	default:
		delete(w.runs, run.fh)
	}
	w.cond.Broadcast()
	return true
}

// invalidator drops the guest's pages of the files whose write failed at
// the server after it was answered here: they hold bytes the file does not,
// and a read served from them would see those. notify may drop a
// notification when its queue is full, so these are kept apart until the
// kernel has taken them. Writing one waits for the page locks of a READ in
// flight, so it is done here, never on the request or reply path. A kernel
// that will not take one ends the relay: the mount fails rather than
// serving bytes the file does not have.
func (r *Relay) invalidator() {
	defer r.wg.Done()
	w := &r.wb
	backoff := time.Millisecond
	for {
		select {
		case <-r.done:
			return
		case <-w.ikick:
		}
		for {
			w.mu.Lock()
			var node, gen uint64
			for n, g := range w.inval {
				node, gen = n, g
				break
			}
			w.mu.Unlock()
			if gen == 0 {
				break
			}
			switch err := writeDev(r.dev, invalInode(node)); err {
			case nil, unix.ENOENT: // dropped, or the kernel holds nothing of it
				w.mu.Lock()
				if w.inval[node] == gen { // not failed again meanwhile
					delete(w.inval, node)
				}
				w.mu.Unlock()
				w.dropped.Add(1)
				backoff = time.Millisecond
			case unix.ENODEV:
				r.fail(errClosedDev)
				return
			default:
				if backoff > time.Second {
					r.fail(fmt.Errorf("nodefsrelay: the pages of a failed write cannot be dropped: %w", err))
					return
				}
				select {
				case <-r.done:
					return
				case <-time.After(backoff):
				}
				backoff *= 2
			}
		}
	}
}

// writeSender sends the WRITEs that grew while the ones before them were
// out.
func (r *Relay) writeSender() {
	defer r.wg.Done()
	w := &r.wb
	for {
		select {
		case <-r.done:
			return
		case <-w.kick:
		}
		for {
			w.mu.Lock()
			if len(w.ready) == 0 {
				w.mu.Unlock()
				break
			}
			run := w.ready[0]
			w.ready = w.ready[1:]
			m := w.take(run)
			w.cond.Broadcast() // room for the next
			w.mu.Unlock()
			r.send(m)
		}
	}
}

// writeFree: requests no write can be told by.
func writeFree(op uint32) bool {
	switch op {
	case nodefswire.OpForget, nodefswire.OpBatchForget, nodefswire.OpInterrupt, nodefswire.OpGetxattr, nodefswire.OpIoctl, nodefswire.OpInit:
		return true
	}
	return false
}

// writeBarrier holds request msg until the server has answered the writes
// it must come after, and makes an fsync or close of a handle whose write
// failed report it.
func (r *Relay) writeBarrier(msg []byte) {
	if len(msg) < nodefswire.FuseInHeaderLen {
		return
	}
	op := binary.LittleEndian.Uint32(msg[4:])
	if writeFree(op) {
		return
	}
	node := binary.LittleEndian.Uint64(msg[16:])
	w := &r.wb
	w.mu.Lock()
	defer w.mu.Unlock()
	// A request about one file, its own writes; the rest, every write. A
	// file's bytes, size and times are all such a request can tell, and a
	// file's writes are all that change them (a hard link is the same
	// node), so a slow write of one file holds up no request of another.
	// Directory requests (a listing carries its files' sizes), renames,
	// locks and the rest still wait for every write.
	var one bool
	switch op {
	case opRead, opWrite, opRelease, opFlush, opFsync, opGetattr, opSetattr, opOpen:
		one = true
	}
	for !r.stopped() {
		busy := false
		for _, x := range w.runs {
			if !one || x.node == node {
				busy = true
				break
			}
		}
		if !busy {
			break
		}
		w.cond.Wait()
	}
	if len(msg) < nodefswire.FuseInHeaderLen+8 {
		return
	}
	fh, unique := binary.LittleEndian.Uint64(msg[nodefswire.FuseInHeaderLen:]), binary.LittleEndian.Uint64(msg[8:])
	switch op {
	case opRelease:
		delete(w.errs, fh)
		delete(w.ends, fh)
	case opFlush:
		if e, ok := w.errs[fh]; ok {
			w.fail[unique] = e.errno
		}
	case opFsync:
		for _, e := range w.errs { // any handle's: the file is not whole
			if e.node == node {
				w.fail[unique] = e.errno
			}
		}
	}
}

// writeFailed: the reply to unique must carry a failed write's error, so
// the request is not answered here.
func (r *Relay) writeFailed(unique uint64) bool {
	r.wb.mu.Lock()
	defer r.wb.mu.Unlock()
	_, ok := r.wb.fail[unique]
	return ok
}

// invalInode is a FUSE_NOTIFY_INVAL_INODE of node's pages and attributes.
func invalInode(node uint64) []byte {
	b := make([]byte, nodefswire.FuseOutHeaderLen+24)
	binary.LittleEndian.PutUint32(b, uint32(len(b)))
	binary.LittleEndian.PutUint32(b[4:], notifyInvalInode)
	binary.LittleEndian.PutUint64(b[16:], node)
	return b
}

// answer replies to the kernel's request unique.
func (r *Relay) answer(unique uint64, errno syscall.Errno, body []byte) {
	b := make([]byte, nodefswire.FuseOutHeaderLen, nodefswire.FuseOutHeaderLen+8)
	b = append(b, body...)
	binary.LittleEndian.PutUint32(b, uint32(len(b)))
	binary.LittleEndian.PutUint32(b[4:], uint32(-int32(errno)))
	binary.LittleEndian.PutUint64(b[8:], unique)
	if writeDev(r.dev, b) == unix.ENODEV {
		r.fail(errClosedDev)
	}
}

// WriteStats is how many WRITEs the relay answered itself and how many it
// made of them.
// Dropped is how many failed writes' pages it had the kernel drop, and
// Pending how many it has yet to. Checked is how many WRITEs' pages it looked
// at before their answer, and Older how many of those pages held older bytes.
type WriteStats struct{ Taken, Sent, Dropped, Pending, Checked, Older uint64 }

// Writes reports them.
func (r *Relay) Writes() WriteStats {
	r.wb.mu.Lock()
	pending := uint64(len(r.wb.inval))
	r.wb.mu.Unlock()
	return WriteStats{Taken: r.wb.taken.Load(), Sent: r.wb.sent.Load(), Dropped: r.wb.dropped.Load(), Pending: pending,
		Checked: r.own.checked.Load(), Older: r.own.older.Load()}
}
