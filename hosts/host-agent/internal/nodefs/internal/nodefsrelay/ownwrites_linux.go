package nodefsrelay

// A program reads what it wrote.
//
// The kernel copies a write into its page, lets go of the page and only then
// sends the WRITE. Until the server has it, the page can be dropped (another
// client changed the file, somebody opened it) and read again by another
// program of this guest. That READ may be answered with the bytes from before
// the write, and the kernel keeps them: the write is done, and the program
// that made it reads the file as it was before. One that adds to what it reads
// loses an addition, whatever lock it holds.
//
// The relay sees both requests, so it holds the answer to such a WRITE until
// the kernel has no older bytes where it wrote:
//
//   - Only a READ asked for since the file's last WRITE was answered can have
//     brought them: the kernel writes a file one write at a time, and a READ
//     holds its pages until it is answered, so the next write goes into them
//     after it. Without such a READ the answer goes on at once.
//   - The answer waits for the ones still out, for their bytes come after it
//     otherwise. A READ asked for later reaches the server after the WRITE.
//   - Then the kernel is asked what it holds there (FUSE_NOTIFY_RETRIEVE), and
//     a page with other bytes than the write's is dropped. The kernel does not
//     say when it could not drop one, so it is asked again. If it cannot be
//     asked, keeps the page, or has not said so in a minute, the write fails
//     (EIO): the server may have its bytes, but the program could read others.
//
// Nothing waits in a circle. READs are answered meanwhile, and the question
// takes no page lock. The drop does, and the one page a WRITE keeps locked
// until its answer (written in part, and not in the cache before) holds the
// bytes of that WRITE: it is not dropped. For the same reason pages are not
// just dropped without asking.
//
// The kernel answers for the bytes it takes to be the file's, and learns of
// those a write adds at the end from its answer. So it is told the new size
// first (grow).
//
// A write of mapped pages and one with O_DIRECT need none of this: the first is
// the page, and the kernel itself drops the pages of the second.

import (
	"bytes"
	"cmp"
	"encoding/binary"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/nodefswire"
	"golang.org/x/sys/unix"
)

const (
	opNotifyReply = 41

	notifyInvalInode = 2
	notifyStore      = 4
	notifyRetrieve   = 5

	// questionUnique marks the kernel's answer to a question asked here. The
	// server's own questions have small numbers, and the kernel's requests too.
	questionUnique = 1 << 62

	writeCache = 1       // FUSE_WRITE_CACHE, in fuse_write_in.write_flags
	readOwner  = 2       // FUSE_READ_LOCKOWNER, in fuse_read_in.read_flags
	pageSize   = 4 << 10 // the smallest there is
	questionIn = 40      // fuse_notify_retrieve_in
	entryOut   = 40 + nodefswire.AttrLen
)

type ownWrites struct {
	mu     sync.Mutex
	files  map[uint64]*writableFile // by node
	opens  map[uint64]uint64        // OPENs and CREATEs out that may write: their node (0: the answer says)
	fhs    map[uint64]uint64        // the handles that may write: their node
	reads  map[uint64]*fileRead     // READs of those files out, by unique
	writes map[uint64]*fileWrite    // WRITEs to them out, by unique
	asked  map[uint64]chan heldPages
	last   uint64 // question

	testNotify func(msg []byte) (err error, done bool) // tests: stands before the kernel
	testNote   func(msg []byte) error                  // tests: how one of the server's ends
	testStep   time.Duration                           // tests: a shorter checkStep

	checked, older atomic.Uint64
}

// writableFile is a file with a handle that may write.
type writableFile struct {
	handles int
	// The READs since the last WRITE was answered: those out, and where the
	// answered ones were.
	out    map[uint64]*fileRead
	lo, hi uint64
	// The page being dropped, and whether a READ has asked for it since.
	dropping  uint64
	readAgain bool
}

type fileRead struct {
	f      *writableFile
	lo, hi uint64
	done   chan struct{} // its answer is with the kernel
}

type fileWrite struct {
	f         *writableFile
	node, off uint64
	msg       []byte
	free      bool // msg's buffer goes back to the pool with the answer
}

// heldPages is what the kernel holds of a file, in a buffer of the pool.
type heldPages struct {
	buf  *[]byte
	data []byte
}

// noByte is a page that cannot be read (grow), one for all relays.
var noByte = sync.OnceValues(func() ([]byte, error) {
	return unix.Mmap(-1, 0, pageSize, unix.PROT_NONE, unix.MAP_ANON|unix.MAP_PRIVATE)
})

func (o *ownWrites) init() error {
	o.files = map[uint64]*writableFile{}
	o.opens = map[uint64]uint64{}
	o.fhs = map[uint64]uint64{}
	o.reads = map[uint64]*fileRead{}
	o.writes = map[uint64]*fileWrite{}
	o.asked = map[uint64]chan heldPages{}
	_, err := noByte()
	return err
}

func (f *writableFile) read(lo, hi uint64) {
	if f.hi == 0 {
		f.lo, f.hi = lo, hi
		return
	}
	f.lo, f.hi = min(f.lo, lo), max(f.hi, hi)
}

// forget: a WRITE is answered, so no READ so far can harm the next one.
func (f *writableFile) forget() {
	clear(f.out)
	f.lo, f.hi = 0, 0
}

// request notes a request before it is sent, and before it waits for the
// writes answered here (writeBarrier).
func (o *ownWrites) request(msg []byte) {
	if len(msg) < nodefswire.FuseInHeaderLen+8 {
		return
	}
	op, unique, node := binary.LittleEndian.Uint32(msg[4:]), binary.LittleEndian.Uint64(msg[8:]), binary.LittleEndian.Uint64(msg[16:])
	in := msg[nodefswire.FuseInHeaderLen:]
	o.mu.Lock()
	defer o.mu.Unlock()
	switch op {
	case opOpen, opCreate:
		if binary.LittleEndian.Uint32(in)&unix.O_ACCMODE != unix.O_RDONLY {
			if op == opCreate {
				node = 0
			}
			o.opens[unique] = node
		}
	case opRelease:
		fh := binary.LittleEndian.Uint64(in)
		if node, ok := o.fhs[fh]; ok {
			delete(o.fhs, fh)
			if f := o.files[node]; f.handles > 1 {
				f.handles--
			} else {
				delete(o.files, node)
			}
		}
	case opRead:
		// One past the cache brings no page. Only that one names its lock owner.
		if f := o.files[node]; f != nil && len(in) >= 24 && binary.LittleEndian.Uint32(in[20:])&readOwner == 0 {
			lo := binary.LittleEndian.Uint64(in[8:])
			rd := &fileRead{f: f, lo: lo, hi: lo + uint64(binary.LittleEndian.Uint32(in[16:])), done: make(chan struct{})}
			f.out[unique], o.reads[unique] = rd, rd
			f.readAgain = f.readAgain || rd.lo <= f.dropping && f.dropping < rd.hi
		}
	case opWrite:
		if f := o.files[node]; f != nil && len(msg) > writeHdr &&
			binary.LittleEndian.Uint32(in[20:])&writeCache == 0 && binary.LittleEndian.Uint32(in[32:])&unix.O_DIRECT == 0 {
			o.writes[unique] = &fileWrite{f: f, node: node, off: binary.LittleEndian.Uint64(in[8:]), msg: msg}
		}
	}
}

// mayWrite says whether a handle of this guest may write to node, or is being
// opened for it. A mapping keeps its handle.
func (o *ownWrites) mayWrite(node uint64) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.files[node] != nil {
		return true
	}
	for _, n := range o.opens {
		if n == node {
			return true
		}
	}
	return false
}

// touches: a READ since the last WRITE was answered has a page of [off, end).
// mu held.
func (f *writableFile) touches(off, end uint64) bool {
	lo, hi := off&^(pageSize-1), end
	if f.lo < hi && lo < f.hi {
		return true
	}
	for _, rd := range f.out {
		if rd.lo < hi && lo < rd.hi {
			return true
		}
	}
	return false
}

// takes says whether a WRITE may be answered here, before the server has it.
// If so it counts as answered.
func (o *ownWrites) takes(node, off uint64, size uint32) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	f := o.files[node]
	if f == nil {
		return true
	}
	if f.touches(off, off+uint64(size)) {
		return false
	}
	f.forget()
	return true
}

// keeps says that WRITE msg is not answered yet: its buffer is given back then.
func (o *ownWrites) keeps(msg []byte) bool {
	if binary.LittleEndian.Uint32(msg[4:]) != opWrite {
		return false
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	w := o.writes[binary.LittleEndian.Uint64(msg[8:])]
	if w != nil {
		w.free = true
	}
	return w != nil
}

// opened notes the handle in answer p to an OPEN or CREATE, before the kernel
// has it.
func (o *ownWrites) opened(p []byte) {
	unique := binary.LittleEndian.Uint64(p[8:])
	o.mu.Lock()
	defer o.mu.Unlock()
	node, ok := o.opens[unique]
	if !ok {
		return
	}
	delete(o.opens, unique)
	body := p[nodefswire.FuseOutHeaderLen:]
	if node == 0 && len(body) >= entryOut {
		node, body = binary.LittleEndian.Uint64(body), body[entryOut:]
	}
	if binary.LittleEndian.Uint32(p[4:]) != 0 || node == 0 || len(body) < 8 {
		return
	}
	f := o.files[node]
	if f == nil {
		f = &writableFile{out: map[uint64]*fileRead{}}
		o.files[node] = f
	}
	f.handles++
	o.fhs[binary.LittleEndian.Uint64(body)] = node
}

// readDone: the answer to unique is with the kernel.
func (o *ownWrites) readDone(unique uint64) {
	o.mu.Lock()
	defer o.mu.Unlock()
	rd := o.reads[unique]
	if rd == nil {
		return
	}
	delete(o.reads, unique)
	if _, ok := rd.f.out[unique]; ok {
		delete(rd.f.out, unique)
		rd.f.read(rd.lo, rd.hi)
	}
	close(rd.done)
}

// holdWrite takes the answer to a WRITE that must wait (see above). It reports
// whether it did; the reader goes on at once.
func (r *Relay) holdWrite(p []byte) bool {
	o := &r.own
	unique := binary.LittleEndian.Uint64(p[8:])
	o.mu.Lock()
	w := o.writes[unique]
	if w == nil {
		o.mu.Unlock()
		return false
	}
	end := w.off
	if binary.LittleEndian.Uint32(p[4:]) == 0 && len(p) >= nodefswire.FuseOutHeaderLen+4 {
		end += uint64(min(int(binary.LittleEndian.Uint32(p[nodefswire.FuseOutHeaderLen:])), len(w.msg)-writeHdr))
	}
	if end == w.off || !w.f.touches(w.off, end) {
		if end > w.off {
			r.sizes.wrote(w.node, end)
		}
		o.answerWrite(unique, w)
		o.mu.Unlock()
		return false
	}
	var wait []*fileRead
	for _, rd := range w.f.out {
		if rd.lo < end && w.off&^(pageSize-1) < rd.hi {
			wait = append(wait, rd)
		}
	}
	o.mu.Unlock()
	p = append([]byte(nil), p...)
	r.wg.Add(1)
	go func() {
		defer r.wg.Done()
		c := &check{r: r, w: w, end: end, step: time.NewTicker(cmp.Or(r.own.testStep, checkStep)), left: checkSteps}
		defer c.step.Stop()
		if c.older(wait) {
			r.sizes.wrote(w.node, end)
		} else {
			p = eioReply(p)
		}
		if r.stopped() {
			return
		}
		o.checked.Add(1)
		o.mu.Lock()
		o.answerWrite(unique, w)
		o.mu.Unlock()
		if writeDev(r.dev, p) == unix.ENODEV {
			r.fail(errClosedDev)
		}
	}()
	return true
}

// answerWrite: the answer to w goes to the kernel now. mu held.
func (o *ownWrites) answerWrite(unique uint64, w *fileWrite) {
	delete(o.writes, unique)
	w.f.forget()
	if b := w.msg[:cap(w.msg)]; w.free {
		bufPool.Put(&b)
	}
	w.msg = nil
}

// askTries is how often the kernel is asked, or told to drop a page, until the
// write fails: for some 60 ms, if it answers.
const askTries = 6

// askPages is how many pages it is asked for at most, some 30 ms.
const askPages = 1 << 10

// checkSteps times checkStep is how long all of a check may take. It is counted
// in steps, for the clock goes on while a sandbox is stopped.
const (
	checkSteps = 60
	checkStep  = time.Second
)

// check is what the answer to w, which ended at end, waits for.
type check struct {
	r    *Relay
	w    *fileWrite
	end  uint64
	step *time.Ticker
	left int
}

// over: there is no time left, or the relay ended.
func (c *check) over() bool { return c.left <= 0 || c.r.stopped() }

// await waits for ch. false: it is over before.
func await[T any](c *check, ch <-chan T) (v T, ok bool) {
	for !c.over() {
		select {
		case v = <-ch:
			return v, true
		case <-c.step.C:
			c.left--
		case <-c.r.done:
		}
	}
	return v, false
}

func (c *check) tryLater(try int) { await(c, time.After(time.Millisecond<<try)) }

// notifyKernel sends the kernel a notification of the relay's own, of msg and
// body. ENOENT: it does not know the file (any more), so it holds no page of it.
func (r *Relay) notifyKernel(msg, body []byte) error {
	if f := r.own.testNotify; f != nil {
		if err, done := f(msg); done {
			return err
		}
	}
	err := error(unix.EINTR)
	for err == unix.EINTR {
		_, err = unix.Writev(r.dev, [][]byte{msg, body})
	}
	if err == unix.ENODEV {
		r.fail(errClosedDev)
	}
	return err
}

// aside does f, which waits for a page in the kernel. That one may be locked
// until a READ is answered, or the relay ends the connection.
func (c *check) aside(f func() error) <-chan error {
	done := make(chan error, 1)
	c.r.wg.Add(1)
	go func() {
		defer c.r.wg.Done()
		done <- f()
	}()
	return done
}

// older waits for the READs wait, drops the kernel's pages that hold other bytes
// than w wrote, and reports whether it holds none now.
func (c *check) older(wait []*fileRead) bool {
	for _, rd := range wait {
		if _, ok := await(c, rd.done); !ok {
			return false
		}
	}
	o, w := &c.r.own, c.w
	o.mu.Lock()
	lo, hi := max(w.off, w.f.lo), min(c.end, w.f.hi)
	o.mu.Unlock()
	grown := false
	for try := 0; lo < hi; {
		got, err := c.pages(lo, uint32(hi-lo))
		if err == unix.ENOENT {
			return true
		} else if err != nil {
			if try++; try == askTries || c.over() {
				return false
			}
			c.tryLater(try)
			continue
		}
		n := uint64(len(got.data))
		for at := lo; at < lo+n; {
			next := min(at&^(pageSize-1)+pageSize, lo+n)
			if !w.wrote(got.data[at-lo:next-lo], at) {
				o.older.Add(1)
				if !c.drop(at, next) {
					bufPool.Put(got.buf)
					return false
				}
			}
			at = next
		}
		if got.buf != nil {
			bufPool.Put(got.buf)
		}
		switch {
		case n > 0:
			lo += n
		case !grown: // no page there, or past the size the kernel knows
			if grown = c.grow(); !grown {
				return false // it may hold other bytes past that size
			}
		default:
			lo = lo&^(pageSize-1) + pageSize
		}
	}
	return true
}

// wrote says whether b is what w wrote at off.
func (w *fileWrite) wrote(b []byte, off uint64) bool {
	return bytes.Equal(b, w.msg[writeHdr:][off-w.off:][:len(b)])
}

// drop drops the page of [at, next), which holds other bytes than the write's
// there. A READ that asks for it afterwards says that it is gone; what that one
// brings is newer than the write.
func (c *check) drop(at, next uint64) bool {
	o, w := &c.r.own, c.w
	o.mu.Lock()
	w.f.dropping, w.f.readAgain = at&^(pageSize-1), false
	o.mu.Unlock()
	return c.evict(at, next, pageSize, func(left []byte) bool {
		o.mu.Lock()
		defer o.mu.Unlock()
		return w.f.readAgain || w.wrote(left, at)
	})
}

// evict has the kernel drop its pages from the one of at on, as many bytes as
// size, or all if that is 0. It reports whether those of [at, next) are gone,
// which the kernel does not say: gone is asked about what it still shows of one.
// Only a page that a program changes through a mapping can stay, so if none can,
// nothing is asked. false also: they are too many to ask for.
func (c *check) evict(at, next, size uint64, gone func(left []byte) bool) bool {
	msg := invalPages(c.w.node, at&^(pageSize-1), size)
	for try := range askTries {
		if try > 0 {
			c.tryLater(try)
		}
		stays := c.r.own.mayWrite(c.w.node)
		if stays && next-at > askPages*pageSize {
			return false
		}
		err, ok := await(c, c.aside(func() error { return c.r.notifyKernel(msg, nil) }))
		if !ok {
			return false
		}
		if err == nil && !stays && !c.r.own.mayWrite(c.w.node) {
			return true
		}
		for page := at; page < next && err == nil && ok; {
			end := min(page&^(pageSize-1)+pageSize, next)
			var got heldPages
			if got, err = c.pages(page, uint32(end-page)); got.buf != nil {
				ok = len(got.data) == 0 || gone(got.data)
				bufPool.Put(got.buf)
			}
			page = end
		}
		if err == unix.ENOENT || err == nil && ok {
			return true
		}
	}
	return false
}

// pages asks the kernel for its bytes of the file from off on. It answers with
// those up to the first page it does not hold, and to the size it knows.
func (c *check) pages(off uint64, size uint32) (heldPages, error) {
	o := &c.r.own
	ch := make(chan heldPages, 1)
	o.mu.Lock()
	o.last++
	q := o.last | questionUnique
	o.asked[q] = ch
	o.mu.Unlock()
	b := make([]byte, nodefswire.FuseOutHeaderLen+32) // fuse_notify_retrieve_out
	binary.LittleEndian.PutUint32(b, uint32(len(b)))
	binary.LittleEndian.PutUint32(b[4:], notifyRetrieve)
	binary.LittleEndian.PutUint64(b[16:], q)
	binary.LittleEndian.PutUint64(b[24:], c.w.node)
	binary.LittleEndian.PutUint64(b[32:], off)
	binary.LittleEndian.PutUint32(b[40:], size)
	err := c.r.notifyKernel(b, nil)
	if err == nil {
		if got, ok := await(c, ch); ok {
			return got, nil
		}
		err = unix.ETIMEDOUT
	}
	o.mu.Lock()
	delete(o.asked, q)
	o.mu.Unlock()
	return heldPages{}, err
}

// answered takes the kernel's answer to a question asked here, with its
// buffer.
func (o *ownWrites) answered(buf *[]byte, msg []byte) bool {
	if len(msg) < nodefswire.FuseInHeaderLen+questionIn || binary.LittleEndian.Uint32(msg[4:]) != opNotifyReply {
		return false
	}
	q := binary.LittleEndian.Uint64(msg[8:])
	if q&questionUnique == 0 {
		return false
	}
	o.mu.Lock()
	ch := o.asked[q]
	delete(o.asked, q)
	o.mu.Unlock()
	if ch == nil {
		bufPool.Put(buf)
		return true
	}
	ch <- heldPages{buf: buf, data: msg[nodefswire.FuseInHeaderLen+questionIn:]}
	return true
}

// grow has the kernel take the file to be as long as the write made it, if it
// takes it to be shorter, as it will once it has the write's answer.
// FUSE_NOTIFY_STORE does that before it looks for the page of the bytes to
// store. Here that is one byte which cannot be read, so it stores nothing: its
// page may be locked until the write's answer, and a byte stored after that
// could replace a newer one. false: the kernel may still take it to be shorter.
func (c *check) grow() bool {
	b := make([]byte, nodefswire.FuseOutHeaderLen+24) // fuse_notify_store_out
	binary.LittleEndian.PutUint32(b, uint32(len(b)+1))
	binary.LittleEndian.PutUint32(b[4:], notifyStore)
	binary.LittleEndian.PutUint64(b[16:], c.w.node)
	binary.LittleEndian.PutUint64(b[24:], c.end-1)
	binary.LittleEndian.PutUint32(b[32:], 1)
	hole, err := noByte()
	if err != nil {
		return true // not mounted then
	}
	done := c.aside(func() error { return c.r.notifyKernel(b, hole[:1]) })
	for nap := 20 * time.Microsecond; !c.over(); nap = min(2*nap, 5*time.Millisecond) {
		select {
		case err := <-done:
			// The byte, or no memory for its page: it has the size by then.
			// With any other error it did not get that far.
			return err == unix.EFAULT || err == unix.ENOMEM
		case <-c.step.C:
			c.left--
		case <-time.After(nap):
		}
		// Waiting for the page, so there is one: the kernel shows its last
		// byte once it knows the size.
		got, _ := c.pages(c.end-1, 1)
		if got.buf != nil {
			bufPool.Put(got.buf)
		}
		if len(got.data) > 0 {
			return true
		}
	}
	return false
}

// invalPages is a FUSE_NOTIFY_INVAL_INODE of node's pages in [off, off+size).
func invalPages(node, off, size uint64) []byte {
	b := invalInode(node)
	binary.LittleEndian.PutUint64(b[24:], off)
	binary.LittleEndian.PutUint64(b[32:], size)
	return b
}
